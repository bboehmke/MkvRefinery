// Command-line web server for MkvRefinery. It serves the static UI and
// exposes a small set of JSON endpoints that wrap mkvtoolnix operations.
package main

import (
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
)

var version = "0.0.0-dev"

type ListRequest struct {
	Path string `json:"path"`
}

func apiList(writer http.ResponseWriter, request *http.Request) {
	if request.Method != http.MethodPost {
		http.Error(writer, "method", http.StatusMethodNotAllowed)
		return
	}

	var req ListRequest
	if err := json.NewDecoder(request.Body).Decode(&req); err != nil {
		http.Error(writer, err.Error(), http.StatusBadRequest)
		return
	}

	var files []string
	err := filepath.Walk(req.Path, func(p string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return nil
		}
		if filepath.Ext(p) == ".mkv" || filepath.Ext(p) == ".MKV" {
			files = append(files, p)
		}
		return nil
	})
	if err != nil {
		http.Error(writer, err.Error(), http.StatusInternalServerError)
		return
	}
	json.NewEncoder(writer).Encode(files)
}

type InfoRequest struct {
	Path string `json:"path"`
}

func apiInfo(writer http.ResponseWriter, request *http.Request) {
	if request.Method != http.MethodPost {
		http.Error(writer, "method", http.StatusMethodNotAllowed)
		return
	}

	var req InfoRequest
	if err := json.NewDecoder(request.Body).Decode(&req); err != nil {
		http.Error(writer, err.Error(), http.StatusBadRequest)
		return
	}

	info, err := MkvLoadInfo(req.Path)
	if err != nil {
		http.Error(writer, err.Error(), http.StatusInternalServerError)
		return
	}
	json.NewEncoder(writer).Encode(info)
}

type ActionRequest struct {
	Action  string `json:"action"`
	Path    string `json:"path"`
	UID     string `json:"uid,omitempty"`
	Title   string `json:"title,omitempty"`
	Enabled bool   `json:"enabled,omitempty"`
}
type ActionResponse struct {
	Ok    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
}

func apiAction(writer http.ResponseWriter, request *http.Request) {
	if request.Method != http.MethodPost {
		http.Error(writer, "method", http.StatusMethodNotAllowed)
		return
	}

	var req ActionRequest
	if err := json.NewDecoder(request.Body).Decode(&req); err != nil {
		http.Error(writer, err.Error(), http.StatusBadRequest)
		return
	}

	var err error
	switch req.Action {
	case "setDefault":
		err = MkvSetDefault(req.Path, req.UID, req.Enabled)
	case "setForced":
		err = MkvSetForced(req.Path, req.UID, req.Enabled)
	case "setTitle":
		err = MkvSetTitle(req.Path, req.Title)
	default:
		err = errors.New("unknown action")
	}
	response := ActionResponse{
		Ok: err == nil,
	}
	if err != nil {
		response.Error = err.Error()
	}

	json.NewEncoder(writer).Encode(response)
}

//go:embed web/*
var web embed.FS

func main() {
	fmt.Printf("MkvRefinery %s\n", version)

	mux := http.NewServeMux()

	// remove subdir from assets
	sub, err := fs.Sub(web, "web")
	if err != nil {
		panic(err)
	}

	// Serve the web UI static files
	mux.Handle("/", http.FileServer(http.FS(sub)))

	// /api/list - return just the list of paths for progress-first scanning
	mux.HandleFunc("/api/list", apiList)

	// /api/info - returns metadata for a single file (used by the two-step scan)
	mux.HandleFunc("/api/info", apiInfo)

	// /api/action - generic action endpoint for mkvpropedit/mkvmerge operations
	mux.HandleFunc("/api/action", apiAction)

	// /api/version - returns the current version of the server
	mux.HandleFunc("/api/version", func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(version))
	})

	log.Println("Starting server on :8080")
	log.Fatal(http.ListenAndServe(":8080", mux))
}
