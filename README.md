MkvRefinery Web (Go)

This is a simple web conversion of the old Qt desktop app. It scans a directory for .mkv files and exposes edit operations using mkvtoolnix (`mkvmerge`, `mkvpropedit`).

Quick start:

```bash
cd /home/benjamin/GoProjects/MkvRefinery
go run ./cmd/mkvrefinery
# open http://localhost:8080 and enter a directory path
```

Requirements: `mkvmerge` and `mkvpropedit` must be installed and in PATH.
