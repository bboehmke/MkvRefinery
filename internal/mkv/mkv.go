// Package mkv provides lightweight helpers to call mkvtoolnix binaries
// and extract/modify simple metadata used by the web UI.
package mkv

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// Track represents a single track inside an MKV file as presented to the UI.
// Fields mirror the subset of properties produced by `mkvmerge -J`.
type Track struct {
	ID       int    `json:"id"`
	UID      string `json:"uid"`
	Name     string `json:"name"`
	Default  bool   `json:"default"`
	Forced   bool   `json:"forced"`
	Type     string `json:"type"`
	Language string `json:"language"`
}

// MkvInfo contains lightweight metadata about a file and its tracks.
// It is intentionally serializable to JSON for the frontend.
type MkvInfo struct {
	Path   string  `json:"path"`
	File   string  `json:"file"`
	Title  string  `json:"title"`
	Tracks []Track `json:"tracks"`
}

// LoadMkv executes `mkvmerge -J <path>` and returns a parsed MkvInfo.
// It normalizes UID number formats and synthesizes human-friendly track names
// (language + index) for display in the UI.
func LoadMkv(path string) (MkvInfo, error) {
	var info MkvInfo
	cmd := exec.Command("mkvmerge", "-J", path)
	out, err := cmd.Output()
	if err != nil {
		// capture stderr
		if ee, ok := err.(*exec.ExitError); ok {
			return info, errors.New(string(ee.Stderr))
		}
		return info, err
	}

	// mkvmerge sometimes emits numeric uid that may be outside JSON number range for Go
	// but decoding as json.Number is fine. We'll unmarshal into interface and extract.
	var raw map[string]interface{}
	dec := json.NewDecoder(bytes.NewReader(out))
	dec.UseNumber()
	if err := dec.Decode(&raw); err != nil {
		return info, err
	}

	// extract title
	title := "???"
	if c, ok := raw["container"].(map[string]interface{}); ok {
		if props, ok := c["properties"].(map[string]interface{}); ok {
			if t, ok := props["title"].(string); ok && t != "" {
				title = t
			}
		}
	}

	tracksOut := []Track{}
	if tracks, ok := raw["tracks"].([]interface{}); ok {
		// counters for naming
		audioCnt := map[string]int{}
		subCnt := map[string]int{}
		order := 0
		for _, tr := range tracks {
			if trm, ok := tr.(map[string]interface{}); ok {
				t := Track{}
				if idn, ok := trm["id"].(json.Number); ok {
					id, _ := idn.Int64()
					t.ID = int(id)
				} else if idf, ok := trm["id"].(float64); ok {
					t.ID = int(idf)
				}
				if typ, ok := trm["type"].(string); ok {
					t.Type = typ
				}
				if prop, ok := trm["properties"].(map[string]interface{}); ok {
					if u, ok := prop["uid"]; ok {
						switch uu := u.(type) {
						case json.Number:
							t.UID = uu.String()
						case float64:
							// This fallback is only used when the JSON decoder provides a float.
							// It should not be relied upon for very large track UIDs.
							t.UID = fmt.Sprintf("%.0f", uu)
						case string:
							t.UID = uu
						}
					}
					if df, ok := prop["default_track"].(bool); ok {
						t.Default = df
					}
					if ff, ok := prop["forced_track"].(bool); ok {
						t.Forced = ff
					}
					if lang, ok := prop["language"].(string); ok {
						t.Language = lang
					}
				}

				// create name like "en (1)"
				if t.Type == "audio" {
					cnt := audioCnt[t.Language] + 1
					audioCnt[t.Language] = cnt
					t.Name = fmt.Sprintf("%s (%d)", t.Language, cnt)
				} else if t.Type == "subtitles" {
					cnt := subCnt[t.Language] + 1
					subCnt[t.Language] = cnt
					t.Name = fmt.Sprintf("%s (%d)", t.Language, cnt)
				} else {
					t.Name = fmt.Sprintf("track-%d", order)
				}

				tracksOut = append(tracksOut, t)
				order++
			}
		}
	}

	info = MkvInfo{
		Path:   path,
		File:   filepath.Base(path),
		Title:  title,
		Tracks: tracksOut,
	}
	return info, nil
}

// SetDefault toggles the 'default' flag for a given track UID using mkvpropedit.
func SetDefault(path string, uid uint64, enabled bool) error {
	args := []string{path, "--edit", fmt.Sprintf("track:=%d", uid), "--set", fmt.Sprintf("flag-default=%d", boolToInt(enabled)), "-q"}
	return runSimple("mkvpropedit", args...)
}

// SetForced toggles the 'forced' flag for a given track UID using mkvpropedit.
func SetForced(path string, uid uint64, enabled bool) error {
	args := []string{path, "--edit", fmt.Sprintf("track:=%d", uid), "--set", fmt.Sprintf("flag-forced=%d", boolToInt(enabled)), "-q"}
	return runSimple("mkvpropedit", args...)
}

// SetTitle sets the container title for the file using mkvpropedit.
// Pass an empty string to clear the title (frontend uses this to set filename->title).
func SetTitle(path string, title string) error {
	args := []string{path, "--set", fmt.Sprintf("title=%s", title)}
	return runSimple("mkvpropedit", args...)
}

// ReorderTracks reorders audio/subtitle tracks so that the default track, if set,
// becomes the first track of its type. It creates a temporary backup and invokes
// `mkvmerge` to produce a reordered output, restoring the filename afterwards.
func ReorderTracks(path string) error {
	// load mkv info
	info, err := LoadMkv(path)
	if err != nil {
		return err
	}

	// separate audio and subtitles, compute trackOrder as original order
	if len(info.Tracks) == 0 {
		return errors.New("no tracks")
	}

	// find first and default for audio and subtitles
	// build mapping id->index
	idIndex := map[int]int{}
	for i, t := range info.Tracks {
		idIndex[t.ID] = i
	}

	// For simplicity, we will reorder so that for each type, default becomes first if not already
	// Build orders slice of track ids preserving grouping by type (0:audio then 0:subtitle)
	audio := []Track{}
	subs := []Track{}
	for _, t := range info.Tracks {
		if t.Type == "audio" {
			audio = append(audio, t)
		} else if t.Type == "subtitles" {
			subs = append(subs, t)
		}
	}

	changed := false
	// helper to maybe swap
	swapDefaultToFirst := func(tracks []Track) ([]int, bool) {
		if len(tracks) <= 1 {
			ids := []int{}
			for _, t := range tracks {
				ids = append(ids, t.ID)
			}
			return ids, false
		}
		first := tracks[0]
		var def *Track
		for i := range tracks {
			if tracks[i].Default {
				def = &tracks[i]
				break
			}
		}
		if def != nil && def.ID != first.ID {
			// swap positions
			ids := []int{def.ID}
			for _, t := range tracks {
				if t.ID != def.ID {
					ids = append(ids, t.ID)
				}
			}
			return ids, true
		}
		ids := []int{}
		for _, t := range tracks {
			ids = append(ids, t.ID)
		}
		return ids, false
	}

	audioOrder, aChanged := swapDefaultToFirst(audio)
	subOrder, sChanged := swapDefaultToFirst(subs)
	if aChanged || sChanged {
		changed = true
	}

	if !changed {
		return nil
	}

	// Build track-order string: we will prefix audio and subtitles with "0:" and "0:" respectively
	orders := []string{}
	for _, id := range audioOrder {
		orders = append(orders, fmt.Sprintf("0:%d", id))
	}
	for _, id := range subOrder {
		orders = append(orders, fmt.Sprintf("0:%d", id))
	}

	// rename original
	backup := path + ".org"
	if err := os.Rename(path, backup); err != nil {
		return fmt.Errorf("failed to move original: %w", err)
	}

	// run mkvmerge -o path --track-order orders backup
	args := []string{"-o", path, "--track-order", strings.Join(orders, ","), backup}
	if err := runLong("mkvmerge", args...); err != nil {
		return fmt.Errorf("mkvmerge failed: %w", err)
	}

	// remove backup
	if err := os.Remove(backup); err != nil {
		return fmt.Errorf("failed remove backup: %w", err)
	}
	return nil
}

// boolToInt converts a boolean to 0/1 used by mkvpropedit flag values.
func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

// runSimple executes a short-lived command and returns any captured stderr as
// an error message. Used for mkvpropedit invocations.
func runSimple(command string, args ...string) error {
	cmd := exec.Command(command, args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	if err := cmd.Run(); err != nil {
		if stderr.Len() == 0 && stdout.Len() > 0 {
			return fmt.Errorf("%s", stdout.String())
		}
		return fmt.Errorf("%s", stderr.String())
	}
	return nil
}

// runLong executes a command expected to produce output or run longer (mkvmerge).
// It captures stdout/stderr and formats an error if the command fails.
func runLong(command string, args ...string) error {
	cmd := exec.Command(command, args...)
	var stderr bytes.Buffer
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%s %s", stderr.String(), err.Error())
	}
	return nil
}
