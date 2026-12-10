package main

import (
	"bufio"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"time"

	_ "modernc.org/sqlite"
)

// Alle Gesundheitstabellen tragen user_id im Primärschlüssel. Jede Abfrage
// muss nach user_id filtern – die ID kommt nur aus Sitzung oder MCP-Token.
const schema = `
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, pw TEXT NOT NULL,
  admin INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL,
  suunto_user TEXT NOT NULL DEFAULT '', connected INTEGER NOT NULL DEFAULT 0,
  sleep_goal INTEGER NOT NULL DEFAULT 480);
CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS invites(hash TEXT PRIMARY KEY, reset_user INTEGER REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS mcp_tokens(id INTEGER PRIMARY KEY, hash TEXT NOT NULL UNIQUE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, label TEXT NOT NULL, created INTEGER NOT NULL, last_used INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS sync_state(user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, stream TEXT NOT NULL,
  last_try INTEGER NOT NULL DEFAULT 0, last_ok INTEGER NOT NULL DEFAULT 0, last_deep INTEGER NOT NULL DEFAULT 0,
  fails INTEGER NOT NULL DEFAULT 0, bad_lines INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '', PRIMARY KEY(user_id,stream));
CREATE TABLE IF NOT EXISTS checkins(user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, date TEXT NOT NULL, feel TEXT NOT NULL, PRIMARY KEY(user_id,date));
CREATE TABLE IF NOT EXISTS reps(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, date TEXT NOT NULL, ts INTEGER NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS reps_day ON reps(user_id,date,kind);
CREATE TABLE IF NOT EXISTS records(user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, stream TEXT NOT NULL,
  k TEXT NOT NULL, ts INTEGER NOT NULL, raw TEXT NOT NULL, PRIMARY KEY(user_id,stream,k));
CREATE INDEX IF NOT EXISTS records_ts ON records(user_id,stream,ts);
`

func openDB(path string) (*sql.DB, error) {
	db, err := sql.Open("sqlite", "file:"+path+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(8000)&_pragma=foreign_keys(1)&_txlock=immediate")
	if err != nil {
		return nil, err
	}
	if _, err = db.Exec(schema); err != nil {
		return nil, err
	}
	// Spalten, die nach 0.1.0 dazukamen.
	for _, c := range [][2]string{{"age_group", "TEXT NOT NULL DEFAULT ''"}, {"train_days", "INTEGER NOT NULL DEFAULT 3"}, {"wake_goal", "INTEGER NOT NULL DEFAULT -1"}} {
		var n int
		if err = db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('users') WHERE name=?`, c[0]).Scan(&n); err != nil {
			return nil, err
		}
		if n == 0 {
			if _, err = db.Exec("ALTER TABLE users ADD COLUMN " + c[0] + " " + c[1]); err != nil {
				return nil, err
			}
		}
	}
	return db, nil
}

type wellnessLine struct {
	Timestamp string          `json:"timestamp"`
	Entry     json.RawMessage `json:"entryData"`
}

// recordKey bestimmt den stabilen Schlüssel eines Datensatzes und entfernt
// Ortsdaten aus Workouts (das Dashboard braucht sie nicht).
func recordKey(stream string, line []byte) (key string, ts int64, raw []byte, err error) {
	if stream == "workouts" {
		var m map[string]any
		if err = json.Unmarshal(line, &m); err != nil {
			return
		}
		key, _ = m["key"].(string)
		st, _ := m["startTime"].(float64)
		if key == "" || st <= 0 {
			err = errors.New("workout ohne key/startTime")
			return
		}
		for _, f := range []string{"polyline", "startPosition", "stopPosition", "centerPosition", "username"} {
			delete(m, f)
		}
		raw, err = json.Marshal(m)
		return key, int64(st), raw, err
	}
	var l wellnessLine
	if err = json.Unmarshal(line, &l); err != nil {
		return
	}
	t, err := time.Parse(time.RFC3339, l.Timestamp)
	if err != nil {
		return
	}
	if len(l.Entry) == 0 || l.Entry[0] != '{' {
		err = errors.New("entryData fehlt")
		return
	}
	ts, key, raw = t.UnixMilli(), fmt.Sprint(t.UnixMilli()), append([]byte(nil), line...)
	if stream == "sleep" {
		var e struct {
			ID  int64  `json:"sleepId"`
			End string `json:"bedtimeEnd"`
		}
		if err = json.Unmarshal(l.Entry, &e); err != nil {
			return
		}
		if e.ID == 0 {
			err = errors.New("sleepId fehlt")
			return
		}
		// Zwischenstände einer Nacht bleiben als Rohdaten erhalten.
		key = fmt.Sprintf("%d|%s", e.ID, e.End)
	}
	return
}

// ingest schreibt einen NDJSON-Strom in EINER Transaktion. finish wird vor dem
// Commit aufgerufen (Exit-Code des Abrufs) – bei Fehler wird nichts übernommen.
func ingest(db *sql.DB, uid int64, stream string, r io.Reader, finish func() error) (n, bad int, err error) {
	type rec struct {
		k   string
		ts  int64
		raw []byte
	}
	var recs []rec
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64<<10), 16<<20)
	for sc.Scan() {
		if len(sc.Bytes()) == 0 {
			continue
		}
		k, ts, raw, e := recordKey(stream, sc.Bytes())
		if e != nil {
			bad++
			continue
		}
		recs = append(recs, rec{k, ts, raw})
	}
	scanErr := sc.Err()
	if scanErr != nil {
		_, _ = io.Copy(io.Discard, r)
	}
	if err = finish(); err != nil {
		return 0, bad, err
	}
	if scanErr != nil {
		return 0, bad, scanErr
	}
	if bad > 0 && len(recs) == 0 {
		return 0, bad, errors.New("keine lesbare Zeile – Datenformat geändert?")
	}
	tx, err := db.Begin()
	if err != nil {
		return
	}
	defer tx.Rollback()
	st, err := tx.Prepare(`INSERT INTO records VALUES(?,?,?,?,?) ON CONFLICT(user_id,stream,k) DO UPDATE SET ts=excluded.ts, raw=excluded.raw`)
	if err != nil {
		return
	}
	for _, x := range recs {
		if _, err = st.Exec(uid, stream, x.k, x.ts, string(x.raw)); err != nil {
			return
		}
	}
	return len(recs), bad, tx.Commit()
}
