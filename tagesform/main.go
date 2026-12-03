// Tagesform: Suunto-Daten je Person auf dem eigenen Umbrel.
package main

import (
	"database/sql"
	"embed"
	"fmt"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"time"
	_ "time/tzdata"
)

// version setzt der Release-Build per -ldflags.
var version = "dev"

//go:embed web
var webFS embed.FS

type app struct {
	db        *sql.DB
	data      string
	tool      string
	setupCode string
	loc       *time.Location
	syncMu    sync.Mutex
	lim       limiter
	now       func() time.Time
}

func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func newApp(data, tool, code, tz string) (*app, error) {
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return nil, err
	}
	if err = os.MkdirAll(data, 0o700); err != nil {
		return nil, err
	}
	db, err := openDB(filepath.Join(data, "tagesform.db"))
	if err != nil {
		return nil, err
	}
	return &app{db: db, data: data, tool: tool, setupCode: code, loc: loc, lim: limiter{m: map[string][]time.Time{}}, now: time.Now}, nil
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "health" {
		c := http.Client{Timeout: 3 * time.Second}
		if r, err := c.Get("http://127.0.0.1:8080/healthz"); err != nil || r.StatusCode != 200 {
			os.Exit(1)
		}
		return
	}
	code := os.Getenv("SETUP_CODE")
	if len(code) < 12 {
		log.Fatal("SETUP_CODE fehlt oder ist kürzer als 12 Zeichen")
	}
	// Neue Dateien (Datenbank, Sitzungen) nur für den Besitzer lesbar.
	setUmask()
	a, err := newApp(env("DATA_DIR", "/data"), env("SUUNTOOL", "/usr/local/bin/suuntool"), code, env("TZ", "Europe/Berlin"))
	if err != nil {
		log.Fatal(err)
	}
	if len(os.Args) == 4 && os.Args[1] == "import" { // tagesform import <name> <ordner>
		if err := a.importDir(os.Args[2], os.Args[3]); err != nil {
			log.Fatal(err)
		}
		return
	}
	go a.syncLoop()
	srv := &http.Server{Addr: env("LISTEN", ":8080"), Handler: a.routes(), ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 30 * time.Second, WriteTimeout: 2 * time.Minute, IdleTimeout: time.Minute}
	log.Printf("tagesform %s auf %s", version, srv.Addr)
	log.Fatal(srv.ListenAndServe())
}

// importDir übernimmt vorhandene suuntool-Exporte (*.ndjson) in ein Konto.
func (a *app) importDir(name, dir string) error {
	var uid int64
	if err := a.db.QueryRow(`SELECT id FROM users WHERE name=?`, name).Scan(&uid); err != nil {
		return fmt.Errorf("Benutzer %q: %w", name, err)
	}
	files := map[string][]string{"sleep": {"sleep.ndjson", "sleep-latest.ndjson"}, "recovery": {"recovery.ndjson", "recovery-latest.ndjson"},
		"activity": {"activity.ndjson", "activity-latest.ndjson"}, "workouts": {"workouts-stream.ndjson"}}
	for _, st := range streams {
		for _, fn := range files[st] {
			f, err := os.Open(filepath.Join(dir, fn))
			if os.IsNotExist(err) {
				continue
			} else if err != nil {
				return err
			}
			n, bad, err := ingest(a.db, uid, st, f, func() error { return nil })
			f.Close()
			if err != nil {
				return err
			}
			fmt.Printf("%s: %d Datensätze, %d unlesbar\n", fn, n, bad)
		}
	}
	return nil
}

func (a *app) static() http.Handler {
	_ = mime.AddExtensionType(".webmanifest", "application/manifest+json")
	sub, _ := fs.Sub(webFS, "web")
	return http.FileServerFS(sub)
}
