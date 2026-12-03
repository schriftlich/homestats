package main

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestReps(t *testing.T) {
	a := testApp(t)
	h := a.routes()
	c := &client{t: t, h: h}
	c.do("POST", "/api/setup", map[string]string{"code": "einrichtungscode", "name": "Vater", "password": "sehr-geheim-1"}, 200)
	tap := func(v map[string]any, code int) string {
		v["kind"] = "klimmzug"
		return string(c.do("POST", "/api/reps", v, code))
	}
	d := "2026-12-03"
	tap(map[string]any{"date": d, "n": 5}, 200)
	if s := tap(map[string]any{"date": d, "n": 3}, 200); !strings.Contains(s, ":8") {
		t.Fatal(s)
	}
	if s := tap(map[string]any{"date": d, "undo": true}, 200); !strings.Contains(s, ":5") {
		t.Fatal(s)
	}
	tap(map[string]any{"date": "2026-11-26", "n": 1}, 200)
	tap(map[string]any{"date": "2026-11-24", "n": 1}, 400)
	tap(map[string]any{"date": "2026-12-04", "n": 1}, 400)
	tap(map[string]any{"date": d, "n": 0}, 400)
	tap(map[string]any{"date": d, "n": 101}, 400)
	tap(map[string]any{"date": "x", "n": 1}, 400)
	addUser(t, a, 2)
	if m, err := loadReps(a.db, 2, "2000", "3000"); err != nil || len(m) != 0 {
		t.Fatal("fremde Zähler", m, err)
	}
	if s := string(c.do("GET", "/api/report?days=14", nil, 200)); !strings.Contains(s, `"reps":{"klimmzug":5}`) {
		t.Fatal(s)
	}
	if err := a.disconnect(1, true); err != nil {
		t.Fatal(err)
	}
	if m, _ := loadReps(a.db, 1, "2000", "3000"); len(m) != 0 {
		t.Fatal("nicht gelöscht")
	}
}

func TestRepPatterns(t *testing.T) {
	mk := func(n int, reps func(i int) int, sleep func(i int) int) []Day {
		var D []Day
		for i := 0; i < n; i++ {
			d := Day{Date: time.Date(2026, 9, 1+i, 0, 0, 0, 0, time.UTC).Format(iso), Complete: true, Sleep: &Sleep{AsleepMin: sleep(i), HRV: ptr(30 + float64(i%3))}}
			if r := reps(i); r > 0 {
				d.Reps = map[string]int{"kniebeuge": r}
			}
			D = append(D, d)
		}
		return D
	}
	none := func(string) bool { return false }
	alt := func(i int) int { return 10 + i%2*60 }
	if x := repPatterns(mk(60, func(int) int { return 0 }, func(int) int { return 450 }), none); x != nil {
		t.Error(x)
	}
	for _, c := range []struct {
		d    []Day
		want string
	}{
		{mk(20, alt, func(int) int { return 450 }), "erst 19 von 24"},
		{mk(60, func(int) int { return 50 }, func(int) int { return 450 }), "ähneln"},
		{mk(60, alt, func(i int) int { return 430 + i%7*5 + (i+1)%2*40 }), "Min. länger"},
		{mk(60, alt, func(i int) int { return 400 + i*37%120 }), "Schlafdauer: kein klarer"},
	} {
		if s := fmt.Sprint(repPatterns(c.d, none)); !strings.Contains(s, c.want) {
			t.Error(c.want, s)
		}
	}
	if s := fmt.Sprint(repPatterns(mk(60, alt, func(int) int { return 450 }), none)); !strings.Contains(s, "Puls im Schlaf: zu wenige") {
		t.Error(s)
	}
}
