package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"time"
)

type Sleep struct {
	Start      string   `json:"start"`
	End        string   `json:"end"`
	AsleepMin  int      `json:"asleep_min"` // Tief+Leicht+REM, ohne Wachzeit
	InBedMin   int      `json:"in_bed_min"`
	AwakeMin   int      `json:"awake_min"`
	DeepMin    int      `json:"deep_min"`
	LightMin   int      `json:"light_min"`
	RemMin     int      `json:"rem_min"`
	QualityPct *int     `json:"quality_pct"`
	EffPct     *int     `json:"efficiency_pct"` // Anteil Schlaf an der Zeit im Bett
	HRV        *float64 `json:"hrv_ms"`
	HRAvg      *int     `json:"sleep_hr_avg"`
	HRMin      *int     `json:"sleep_hr_min"`
	t0, t1     time.Time
	nap        bool
}
type Day struct {
	Date            string         `json:"date"`
	WearHours       float64        `json:"wear_hours"`
	OffHours        float64        `json:"excluded_hours"` // Werte der vermutlich abgelegten Uhr
	Steps           *int           `json:"steps"`
	Complete        bool           `json:"complete"`
	Sleep           *Sleep         `json:"sleep"`
	NapMin          int            `json:"nap_min"`
	RecoveryMorning *int           `json:"recovery_morning_pct"`
	TSS             *float64       `json:"tss"`
	Reps            map[string]int `json:"reps,omitempty"` // Übungszähler
	morningNap      int
}
type Workout struct {
	Date        string   `json:"date"`
	Start       string   `json:"start"`
	Sport       string   `json:"sport"`
	Minutes     int      `json:"minutes"`
	Km          float64  `json:"km"`
	AscentM     int      `json:"ascent_m"`
	HRAvg       *int     `json:"hr_avg"`
	HRMax       *int     `json:"hr_max"`
	TSS         *float64 `json:"tss"`
	TSSMethod   string   `json:"tss_method"`
	RecoveryH   float64  `json:"suunto_recovery_hours"`
	Effort      string   `json:"effort"` // leicht | mittel | fordernd | "" (ohne Pulsdaten)
	startMillis int64
	sportID     int
}
type Baseline struct {
	Recent   *float64 `json:"recent_7d"`
	Median   *float64 `json:"usual_median"`
	Low      *float64 `json:"usual_low"`
	High     *float64 `json:"usual_high"`
	NRecent  int      `json:"n_recent"`
	NBase    int      `json:"n_baseline"`
	Position string   `json:"position"` // unter | im | über | unbekannt
}
type Load struct {
	Week    string  `json:"week"`
	TSS     float64 `json:"tss"`
	Minutes int     `json:"minutes"`
	Count   int     `json:"count"`
}
type Report struct {
	From           string            `json:"from"`
	To             string            `json:"to"`
	LastData       string            `json:"last_data"`
	DataAgeHours   *float64          `json:"data_age_hours"`
	Days           []Day             `json:"days"`
	Workouts       []Workout         `json:"workouts"`
	Weeks          []Load            `json:"weeks"`
	HRV            Baseline          `json:"hrv"`
	SleepHR        Baseline          `json:"sleep_hr"`
	RecoveryNow    *int              `json:"recovery_now_pct"`
	RecoveryNowAt  string            `json:"recovery_now_at"`
	SleepNights    int               `json:"sleep_nights"`
	CompleteDays   int               `json:"complete_days"`
	ExcludedHours  float64           `json:"excluded_hours"`
	Fitness        *float64          `json:"fitness_42d"`
	Fatigue        *float64          `json:"fatigue_7d"`
	DaysSinceTrain *int              `json:"days_since_training"`
	WorkoutsNoTSS  int               `json:"workouts_without_tss"`
	Notes          []string          `json:"notes"`
	feels          map[string]string // Morgen-Checks je Tag, nur für die Empfehlungen
}

type sample struct {
	t     time.Time
	hr    float64 // Hz
	steps int
	off   bool
}
type recov struct {
	t time.Time
	b float64
}

const iso = "2006-01-02"

func ptr[T any](v T) *T { return &v }

func loadRaw(db *sql.DB, uid int64, stream string, from, to time.Time, fn func(int64, []byte)) error {
	rows, err := db.Query(`SELECT ts,raw FROM records WHERE user_id=? AND stream=? AND ts>=? AND ts<? ORDER BY ts`, uid, stream, from.UnixMilli(), to.UnixMilli())
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var ts int64
		var b []byte
		if err = rows.Scan(&ts, &b); err != nil {
			return err
		}
		fn(ts, b)
	}
	return rows.Err()
}

func loadSleep(db *sql.DB, uid int64, from, to time.Time) ([]Sleep, error) {
	type raw struct {
		ID                            int64   `json:"sleepId"`
		BS                            string  `json:"bedtimeStart"`
		BE                            string  `json:"bedtimeEnd"`
		Nap                           bool    `json:"isNap"`
		Deep                          float64 `json:"deepSleepDuration"`
		Light                         float64 `json:"lightSleepDuration"`
		Rem                           float64 `json:"remSleepDuration"`
		Wake                          float64 `json:"wakeAfterSleepOnsetDuration"`
		Quality, AvgHrv, HrAvg, HrMin *float64
	}
	best := map[int64]Sleep{}
	err := loadRaw(db, uid, "sleep", from, to, func(_ int64, b []byte) {
		var l struct {
			E raw `json:"entryData"`
		}
		if json.Unmarshal(b, &l) != nil {
			return
		}
		e := l.E
		t0, e1 := time.Parse(time.RFC3339, e.BS)
		t1, e2 := time.Parse(time.RFC3339, e.BE)
		asleep := e.Deep + e.Light + e.Rem
		if e1 != nil || e2 != nil || !t1.After(t0) || asleep <= 0 {
			return
		}
		s := Sleep{Start: t0.Format("2006-01-02T15:04"), End: t1.Format("2006-01-02T15:04"), t0: t0, t1: t1, nap: e.Nap,
			AsleepMin: int(math.Round(asleep / 60)), InBedMin: int(t1.Sub(t0).Minutes()), AwakeMin: int(math.Round(e.Wake / 60)),
			DeepMin: int(math.Round(e.Deep / 60)), LightMin: int(math.Round(e.Light / 60)), RemMin: int(math.Round(e.Rem / 60))}
		if s.InBedMin > 0 {
			s.EffPct = ptr(min(100, int(math.Round(asleep/60/float64(s.InBedMin)*100))))
		}
		if e.Quality != nil {
			s.QualityPct = ptr(int(math.Round(*e.Quality * 100)))
		}
		if e.AvgHrv != nil && *e.AvgHrv > 0 {
			s.HRV = e.AvgHrv
		}
		if e.HrAvg != nil && *e.HrAvg > 0 {
			s.HRAvg = ptr(int(math.Round(*e.HrAvg * 60)))
		}
		if e.HrMin != nil && *e.HrMin > 0 {
			s.HRMin = ptr(int(math.Round(*e.HrMin * 60)))
		}
		if o, ok := best[e.ID]; !ok || t1.After(o.t1) {
			best[e.ID] = s
		}
	})
	out := make([]Sleep, 0, len(best))
	for _, s := range best {
		out = append(out, s)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].t0.Before(out[j].t0) })
	return out, err
}

// markOff erkennt eine abgelegte Uhr: mindestens 4 Stunden lückenlos 0 Schritte bei
// fast konstantem Puls (≤ 6 bpm Spanne), ohne Überschneidung mit erkanntem Schlaf.
func markOff(a []sample, sl []Sleep) {
	const w = 24 // 24 × 10 Minuten
	asleep := make([]bool, len(a))
	for i := range a {
		for _, s := range sl {
			if !a[i].t.Before(s.t0) && a[i].t.Before(s.t1) {
				asleep[i] = true
				break
			}
		}
	}
	for i := 0; i+w <= len(a); i++ {
		lo, hi, ok := math.Inf(1), 0.0, true
		for j := i; j < i+w; j++ {
			if asleep[j] || a[j].steps > 0 || a[j].hr <= 0 || j > i && a[j].t.Sub(a[j-1].t) > 15*time.Minute {
				ok = false
				break
			}
			lo, hi = min(lo, a[j].hr), max(hi, a[j].hr)
		}
		if ok && (hi-lo)*60 <= 6.01 {
			for j := i; j < i+w; j++ {
				a[j].off = true
			}
		}
	}
}

func median(v []float64) float64 {
	s := append([]float64(nil), v...)
	sort.Float64s(s)
	n := len(s)
	if n%2 == 1 {
		return s[n/2]
	}
	return (s[n/2-1] + s[n/2]) / 2
}

// baseline vergleicht die letzten 7 Tage mit den 60 Tagen davor. Ohne ≥3 aktuelle
// und ≥14 frühere Nächte gibt es bewusst keine Bewertung.
func baseline(recent, base []float64, minBand float64) Baseline {
	b := Baseline{NRecent: len(recent), NBase: len(base), Position: "unbekannt"}
	if len(recent) >= 3 {
		sum := 0.0
		for _, x := range recent {
			sum += x
		}
		b.Recent = ptr(math.Round(sum/float64(len(recent))*10) / 10)
	}
	if len(base) >= 14 {
		m := median(base)
		dev := make([]float64, len(base))
		for i, x := range base {
			dev[i] = math.Abs(x - m)
		}
		band := max(minBand, 1.4826*median(dev))
		b.Median, b.Low, b.High = ptr(m), ptr(math.Round((m-band)*10)/10), ptr(math.Round((m+band)*10)/10)
	}
	if b.Recent != nil && b.Median != nil {
		switch {
		case *b.Recent < *b.Low:
			b.Position = "unter"
		case *b.Recent > *b.High:
			b.Position = "über"
		default:
			b.Position = "im"
		}
	}
	return b
}

func buildReport(db *sql.DB, uid int64, days int, now time.Time, loc *time.Location) (*Report, error) {
	now = now.In(loc)
	today := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, loc)
	from := today.AddDate(0, 0, -(days - 1))
	hist := from.AddDate(0, 0, -2)
	if h := today.AddDate(0, 0, -70); h.Before(hist) {
		hist = h
	}
	end := now.Add(day)
	r := &Report{From: from.Format(iso), To: today.Format(iso), Days: []Day{}, Workouts: []Workout{}, Weeks: []Load{}, Notes: []string{}}
	sl, err := loadSleep(db, uid, hist, end)
	if err != nil {
		return nil, err
	}
	var act []sample
	if err = loadRaw(db, uid, "activity", from.AddDate(0, 0, -1), end, func(_ int64, b []byte) {
		var l struct {
			T string `json:"timestamp"`
			E struct {
				HR    float64 `json:"hr"`
				Steps float64 `json:"stepCount"`
			} `json:"entryData"`
		}
		if json.Unmarshal(b, &l) == nil {
			if t, e := time.Parse(time.RFC3339, l.T); e == nil {
				act = append(act, sample{t: t, hr: l.E.HR, steps: int(l.E.Steps)})
			}
		}
	}); err != nil {
		return nil, err
	}
	markOff(act, sl)
	var rec []recov
	if err = loadRaw(db, uid, "recovery", from.AddDate(0, 0, -1), end, func(_ int64, b []byte) {
		var l struct {
			T string `json:"timestamp"`
			E struct {
				B *float64 `json:"balance"`
			} `json:"entryData"`
		}
		if json.Unmarshal(b, &l) == nil && l.E.B != nil {
			if t, e := time.Parse(time.RFC3339, l.T); e == nil {
				rec = append(rec, recov{t, *l.E.B})
			}
		}
	}); err != nil {
		return nil, err
	}
	offAt := func(t time.Time) bool {
		i := sort.Search(len(act), func(i int) bool { return !act[i].t.Before(t) })
		return i < len(act) && act[i].t.Sub(t) < 15*time.Minute && act[i].off
	}
	// Einzelne Messpunkte (u. a. der auffällige 70-%-Startwert) zählen nicht:
	// ein Wert braucht mindestens zwei weitere in den drei Stunden davor.
	solid := func(i int) bool {
		return i >= 2 && rec[i].t.Sub(rec[i-2].t) <= 3*time.Hour && !offAt(rec[i].t)
	}
	for i := len(rec) - 1; i >= 0; i-- {
		if solid(i) {
			r.RecoveryNow, r.RecoveryNowAt = ptr(int(math.Round(rec[i].b*100))), rec[i].t.Format("2006-01-02T15:04")
			break
		}
	}

	idx := map[string]int{}
	for d := from; !d.After(today); d = d.AddDate(0, 0, 1) {
		idx[d.Format(iso)] = len(r.Days)
		r.Days = append(r.Days, Day{Date: d.Format(iso)})
	}
	reps, err := loadReps(db, uid, r.From, r.To)
	if err != nil {
		return nil, err
	}
	for i := range r.Days {
		r.Days[i].Reps = reps[r.Days[i].Date]
	}
	for _, s := range act {
		i, ok := idx[s.t.Format(iso)] // Ortszeit der Uhr, nicht des Servers
		if !ok {
			continue
		}
		d := &r.Days[i]
		if s.off {
			d.OffHours += 1. / 6
			continue
		}
		d.WearHours += 1. / 6
		if d.Steps == nil {
			d.Steps = new(int)
		}
		*d.Steps += s.steps
	}
	for i := range r.Days {
		d := &r.Days[i]
		d.WearHours, d.OffHours = math.Round(d.WearHours*10)/10, math.Round(d.OffHours*10)/10
		// Unter einer Stunde Tragezeit ist „0 Schritte“ keine Aussage.
		if d.WearHours < 1 {
			d.Steps = nil
		}
		d.Complete = d.WearHours >= 10 && i < len(r.Days)-1 // der laufende Tag ist nie vollständig
		if d.Complete {
			r.CompleteDays++
		}
		r.ExcludedHours += d.OffHours
	}
	r.ExcludedHours = math.Round(r.ExcludedHours)

	mainNight := map[string]Sleep{}
	for _, s := range sl {
		k := s.t1.Format(iso) // Nacht zählt zum Aufwachtag
		if s.nap {
			if i, ok := idx[k]; ok {
				r.Days[i].NapMin += s.AsleepMin
				if s.t1.Hour() < 12 {
					r.Days[i].morningNap += s.AsleepMin
				}
			}
			continue
		}
		if o, ok := mainNight[k]; !ok || s.AsleepMin > o.AsleepMin {
			mainNight[k] = s
		}
	}
	var hR, hB, pR, pB []float64
	for k, s := range mainNight {
		if i, ok := idx[k]; ok {
			s := s
			r.Days[i].Sleep = &s
			r.SleepNights++
			for j := range rec {
				if !rec[j].t.Before(s.t1) && rec[j].t.Sub(s.t1) <= 2*time.Hour && solid(j) {
					r.Days[i].RecoveryMorning = ptr(int(math.Round(rec[j].b * 100)))
					break
				}
			}
		}
		d, _ := time.ParseInLocation(iso, k, loc)
		age := int(math.Round(today.Sub(d).Hours() / 24))
		if s.HRV != nil {
			if age < 7 {
				hR = append(hR, *s.HRV)
			} else if age < 67 {
				hB = append(hB, *s.HRV)
			}
		}
		if s.HRAvg != nil {
			if age < 7 {
				pR = append(pR, float64(*s.HRAvg))
			} else if age < 67 {
				pB = append(pB, float64(*s.HRAvg))
			}
		}
	}
	r.HRV, r.SleepHR = baseline(hR, hB, 2), baseline(pR, pB, 2)
	if err = addTraining(db, uid, r, idx, from, today, now, loc); err != nil {
		return nil, err
	}

	var last sql.NullInt64
	_ = db.QueryRow(`SELECT MAX(ts) FROM records WHERE user_id=? AND stream IN('activity','recovery')`, uid).Scan(&last)
	if last.Valid {
		t := time.UnixMilli(last.Int64).In(loc)
		r.LastData, r.DataAgeHours = t.Format("2006-01-02T15:04"), ptr(math.Round(now.Sub(t).Hours()*10)/10)
	}
	addNotes(r, days)
	return r, nil
}

func addTraining(db *sql.DB, uid int64, r *Report, idx map[string]int, from, today, now time.Time, loc *time.Location) error {
	daily := map[string]float64{}
	weeks := map[string]*Load{}
	var first, lastW time.Time
	err := loadRaw(db, uid, "workouts", today.AddDate(-1, 0, 0), now.Add(day), func(ts int64, b []byte) {
		var w struct {
			ID                                    int `json:"activityId"`
			TotalTime, TotalDistance, TotalAscent float64
			RecoveryTime                          float64
			Hr                                    struct{ WorkoutAvgHR, WorkoutMaxHR float64 } `json:"hrdata"`
			Tss                                   *struct {
				V *float64 `json:"trainingStressScore"`
				M string   `json:"calculationMethod"`
			} `json:"tss"`
		}
		if json.Unmarshal(b, &w) != nil {
			return
		}
		t := time.UnixMilli(ts).In(loc)
		if first.IsZero() {
			first = t
		}
		lastW = t
		k := t.Format(iso)
		x := Workout{Date: k, Start: t.Format("2006-01-02T15:04"), Sport: sportName(w.ID), Minutes: int(math.Round(w.TotalTime / 60)),
			Km: math.Round(w.TotalDistance/10) / 100, AscentM: int(w.TotalAscent), RecoveryH: math.Round(w.RecoveryTime/360) / 10, startMillis: ts, sportID: w.ID}
		if w.Hr.WorkoutAvgHR > 0 {
			x.HRAvg = ptr(int(w.Hr.WorkoutAvgHR))
		}
		if w.Hr.WorkoutMaxHR > 0 {
			x.HRMax = ptr(int(w.Hr.WorkoutMaxHR))
		}
		y, n := t.ISOWeek()
		wk := fmt.Sprintf("%d-W%02d", y, n)
		if weeks[wk] == nil {
			weeks[wk] = &Load{Week: wk}
		}
		weeks[wk].Count++
		weeks[wk].Minutes += x.Minutes
		if w.Tss != nil && w.Tss.V != nil {
			x.TSS, x.TSSMethod = ptr(math.Round(*w.Tss.V)), w.Tss.M
			daily[k] += *w.Tss.V
			weeks[wk].TSS += *w.Tss.V
			x.Effort = effort(x.TSS, x.Minutes)
		}
		if _, ok := idx[k]; ok {
			if x.TSS == nil {
				r.WorkoutsNoTSS++
			}
			r.Workouts = append(r.Workouts, x)
		}
	})
	if err != nil {
		return err
	}
	sort.Slice(r.Workouts, func(i, j int) bool { return r.Workouts[i].startMillis > r.Workouts[j].startMillis })
	for k, v := range daily {
		if i, ok := idx[k]; ok {
			r.Days[i].TSS = ptr(math.Round(v))
		}
	}
	seen := map[string]bool{}
	for d := from; !d.After(today); d = d.AddDate(0, 0, 1) {
		y, n := d.ISOWeek()
		wk := fmt.Sprintf("%d-W%02d", y, n)
		if seen[wk] {
			continue
		}
		seen[wk] = true
		l := Load{Week: wk}
		if weeks[wk] != nil {
			l = *weeks[wk]
			l.TSS = math.Round(l.TSS)
		}
		r.Weeks = append(r.Weeks, l)
	}
	if lastW.IsZero() {
		return nil
	}
	ld := time.Date(lastW.Year(), lastW.Month(), lastW.Day(), 0, 0, 0, 0, loc)
	r.DaysSinceTrain = ptr(int(math.Round(today.Sub(ld).Hours() / 24)))
	// Gleitende Belastung erst nach 42 Tagen Vorlauf, sonst wäre sie geraten.
	if today.Sub(first) >= 42*day {
		var c, f float64
		for d := time.Date(first.Year(), first.Month(), first.Day(), 0, 0, 0, 0, loc); !d.After(today); d = d.AddDate(0, 0, 1) {
			v := daily[d.Format(iso)]
			c += (v - c) / 42
			f += (v - f) / 7
		}
		r.Fitness, r.Fatigue = ptr(math.Round(c*10)/10), ptr(math.Round(f*10)/10)
	}
	return nil
}

func addNotes(r *Report, days int) {
	add := func(f string, v ...any) { r.Notes = append(r.Notes, fmt.Sprintf(f, v...)) }
	if r.LastData == "" {
		add("Noch keine Gesundheitsdaten vorhanden.")
		return
	}
	if *r.DataAgeHours > 36 {
		add("Die letzten Uhrdaten sind %.0f Stunden alt. Aussagen zum heutigen Zustand sind damit nicht möglich.", *r.DataAgeHours)
	}
	if r.SleepNights*2 < days {
		add("Nur %d von %d Nächten erfasst – für Schlaftrends zu wenig.", r.SleepNights, days)
	}
	if r.ExcludedHours >= 4 {
		add("%.0f Stunden wurden ausgeschlossen, weil die Uhr vermutlich abgelegt war.", r.ExcludedHours)
	}
	say := func(n string, unit string, b Baseline) {
		if b.Position == "unbekannt" {
			add("%s: noch kein persönlicher Vergleich (%d von 3 aktuellen und %d von 14 früheren Nächten).", n, b.NRecent, b.NBase)
		} else {
			w := map[string]string{"unter": "unter deinem", "über": "über deinem", "im": "in deinem"}[b.Position]
			add("%s: Ø %.0f %s in den letzten 7 Tagen, %s üblichen Bereich (%.0f–%.0f).", n, *b.Recent, unit, w, *b.Low, *b.High)
		}
	}
	say("Nächtliche HRV", "ms", r.HRV)
	say("Puls im Schlaf", "bpm", r.SleepHR)
	if r.DaysSinceTrain != nil {
		switch n := *r.DaysSinceTrain; n {
		case 0:
			add("Letztes Training: heute.")
		case 1:
			add("Letztes Training: gestern.")
		default:
			add("Letztes Training: vor %d Tagen.", n)
		}
	}
}
