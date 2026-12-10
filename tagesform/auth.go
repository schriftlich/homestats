package main

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"net/http"
	"regexp"
	"sync"
	"time"

	"golang.org/x/crypto/bcrypt"
)

type user struct {
	ID         int64
	Name       string
	Admin      bool
	Connected  bool
	SuuntoUser string
	SleepGoal  int
	WakeGoal   int
	Group      string
	TrainDays  int
}

func newToken() (plain, hash string) {
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	plain = hex.EncodeToString(b)
	return plain, hashToken(plain)
}
func hashToken(s string) string { h := sha256.Sum256([]byte(s)); return hex.EncodeToString(h[:]) }
func sameSecret(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(hashToken(a)), []byte(hashToken(b))) == 1
}

var nameRe = regexp.MustCompile(`^[\p{L}\p{N}._-]{2,32}$`)

func hashPW(pw string) (string, error) {
	if len(pw) < 10 {
		return "", errors.New("Passwort: mindestens 10 Zeichen")
	}
	if len(pw) > 72 {
		return "", errors.New("Passwort: höchstens 72 Byte")
	}
	b, err := bcrypt.GenerateFromPassword([]byte(pw), 12)
	return string(b), err
}

// limiter bremst Rateversuche je Schlüssel (hinter dem Umbrel-Proxy ist die
// Client-IP nicht verlässlich, deshalb je Benutzername bzw. Aktion).
type limiter struct {
	mu sync.Mutex
	m  map[string][]time.Time
}

func (l *limiter) blocked(k string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	var keep []time.Time
	for _, t := range l.m[k] {
		if time.Since(t) < 15*time.Minute {
			keep = append(keep, t)
		}
	}
	if len(keep) == 0 {
		delete(l.m, k)
	} else {
		l.m[k] = keep
	}
	return len(keep) >= 8
}
func (l *limiter) fail(k string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.m) > 5000 {
		l.m = map[string][]time.Time{}
	}
	l.m[k] = append(l.m[k], time.Now())
}

func (a *app) startSession(w http.ResponseWriter, r *http.Request, uid int64) error {
	plain, h := newToken()
	if _, err := a.db.Exec(`INSERT INTO sessions VALUES(?,?,?)`, h, uid, time.Now().Add(30*day).Unix()); err != nil {
		return err
	}
	http.SetCookie(w, &http.Cookie{Name: "tagesform", Value: plain, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode,
		Secure: r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https", MaxAge: 30 * 86400})
	return nil
}

func (a *app) current(r *http.Request) *user {
	c, err := r.Cookie("tagesform")
	if err != nil {
		return nil
	}
	var u user
	if a.db.QueryRow(`SELECT u.id,u.name,u.admin,u.connected,u.suunto_user,u.sleep_goal,u.age_group,u.train_days,u.wake_goal FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.hash=? AND s.expires>?`,
		hashToken(c.Value), time.Now().Unix()).Scan(&u.ID, &u.Name, &u.Admin, &u.Connected, &u.SuuntoUser, &u.SleepGoal, &u.Group, &u.TrainDays, &u.WakeGoal) != nil {
		return nil
	}
	return &u
}

func (a *app) checkPW(uid int64, pw string) bool {
	var h string
	return a.db.QueryRow(`SELECT pw FROM users WHERE id=?`, uid).Scan(&h) == nil && bcrypt.CompareHashAndPassword([]byte(h), []byte(pw)) == nil
}
