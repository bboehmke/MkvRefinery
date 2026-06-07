// Package mkv provides lightweight helpers to call mkvtoolnix binaries
// and extract/modify simple metadata used by the web UI.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
)

// MkvTrack represents a single track inside an MKV file as presented to the UI.
// Fields mirror the subset of properties produced by `mkvmerge -J`.
type MkvTrack struct {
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
	Path   string     `json:"path"`
	File   string     `json:"file"`
	Title  string     `json:"title"`
	Tracks []MkvTrack `json:"tracks"`
}

// MkvLoadInfo executes `mkvmerge -J <path>` and returns a parsed MkvInfo
func MkvLoadInfo(path string) (MkvInfo, error) {
	var info MkvInfo
	cmd := exec.Command("mkvmerge", "-J", path)
	out, err := cmd.Output()
	if err != nil {
		// capture stderr
		var ee *exec.ExitError
		if errors.As(err, &ee) {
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

	var tracksOut []MkvTrack
	if tracks, ok := raw["tracks"].([]interface{}); ok {
		// counters for naming
		audioCnt := map[string]int{}
		subCnt := map[string]int{}
		order := 0
		for _, tr := range tracks {
			if trm, ok := tr.(map[string]interface{}); ok {
				t := MkvTrack{}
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

// MkvSetDefault toggles the 'default' flag for a given track UID using mkvpropedit.
func MkvSetDefault(path string, uid string, enabled bool) error {
	args := []string{path, "--edit", fmt.Sprintf("track:=%s", uid), "--set", fmt.Sprintf("flag-default=%d", boolToInt(enabled)), "-q"}
	return run("mkvpropedit", args...)
}

// MkvSetForced toggles the 'forced' flag for a given track UID using mkvpropedit.
func MkvSetForced(path string, uid string, enabled bool) error {
	args := []string{path, "--edit", fmt.Sprintf("track:=%s", uid), "--set", fmt.Sprintf("flag-forced=%d", boolToInt(enabled)), "-q"}
	return run("mkvpropedit", args...)
}

// MkvSetTitle sets the container title for the file using mkvpropedit.
// Pass an empty string to clear the title (frontend uses this to set filename->title).
func MkvSetTitle(path string, title string) error {
	args := []string{path, "--set", fmt.Sprintf("title=%s", title)}
	return run("mkvpropedit", args...)
}

// boolToInt converts a boolean to 0/1 used by mkvpropedit flag values.
func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

// run executes a short-lived command and returns any captured stderr as
// an error message. Used for mkvpropedit invocations.
func run(command string, args ...string) error {
	cmd := exec.Command(command, args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	if err := cmd.Run(); err != nil {
		if errors.Is(err, new(exec.ExitError)) {
			if stderr.Len() == 0 && stdout.Len() > 0 {
				return fmt.Errorf("%s", stdout.String())
			}
			return fmt.Errorf("%s", stderr.String())
		}
		return err
	}
	return nil
}
