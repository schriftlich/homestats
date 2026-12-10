package main

import (
	"database/sql"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"
)

// Empfehlungen in Alltagssprache. Feste Regeln statt KI: gleiche Daten führen
// immer zur gleichen Empfehlung, und jede nennt ihre Gründe. Fehlende Messungen
// werden nie als gut oder schlecht gewertet.

var feels = map[string]bool{"fit": true, "normal": true, "muede": true, "krank": true, "schmerzen": true}

type PlanDay struct {
	Date  string `json:"date"`
	State string `json:"state"` // geschafft | vorschlag | frei | vorbei
	Text  string `json:"text"`
}
type Advice struct {
	Date       string     `json:"date"`
	Group      string     `json:"group"` // "" | erwachsen | jugend
	Feel       string     `json:"feel"`
	Level      string     `json:"level"` // ruhe | locker | normal | fordernd | geschafft
	Title      string     `json:"title"`
	What       string     `json:"what"`
	Tomorrow   string     `json:"tomorrow"`
	Evening    string     `json:"evening"`
	Why        []string   `json:"why"`
	Safety     string     `json:"safety"`
	Confidence string     `json:"confidence"` // gut | mittel | gering
	Missing    string     `json:"missing"`
	WeekTitle  string     `json:"week_title"`
	DoneWeek   int        `json:"done_week"`
	Target     int        `json:"target"`
	Plan       []PlanDay  `json:"plan"`
	LastWeek   []string   `json:"last_week"`
	Focus      string     `json:"focus"`
	Month      []string   `json:"month"`
	Patterns   []string   `json:"patterns"`
	SleepPlan  *SleepPlan `json:"sleep_plan"`
}

var strengthSports = map[int]bool{20: true, 23: true, 32: true, 54: true, 63: true, 73: true, 104: true, 120: true}
var noTraining = map[int]bool{58: true, 112: true, 119: true}

// effort ordnet ein Training grob ein; ohne Pulsdaten bleibt es unbekannt.
func effort(tss *float64, min int) string {
	if tss == nil || *tss <= 0 || min <= 0 {
		return ""
	}
	perH := *tss / float64(min) * 60
	switch {
	case *tss >= 80 || perH >= 75 && min >= 20:
		return "fordernd"
	case *tss >= 40 || perH >= 45 && min >= 20:
		return "mittel"
	}
	return "leicht"
}

type trainDay struct {
	min      int
	tss      float64
	strength bool
	hard     bool
	sports   []string
}

func trainDays(ws []Workout) map[string]*trainDay {
	m := map[string]*trainDay{}
	for _, w := range ws {
		if noTraining[w.sportID] {
			continue
		}
		t := m[w.Date]
		if t == nil {
			t = &trainDay{}
			m[w.Date] = t
		}
		t.min += w.Minutes
		if w.TSS != nil {
			t.tss += *w.TSS
		}
		t.strength = t.strength || strengthSports[w.sportID]
		t.hard = t.hard || w.Effort == "fordernd" || t.tss >= 80
		t.sports = append(t.sports, w.Sport)
	}
	for k, t := range m { // kurze Versehen sind keine Einheit
		if t.min < 15 {
			delete(m, k)
		}
	}
	return m
}

func hm(m int) string {
	if m < 60 {
		return fmt.Sprintf("%d min", m)
	}
	return fmt.Sprintf("%d h %02d min", m/60, m%60)
}
func times(n int, one, many string) string {
	if n == 1 {
		return "1 " + one
	}
	return fmt.Sprintf("%d %s", n, many)
}

// slept: Nacht samt Weiterschlafen am Morgen, ohne Nickerchen am Nachmittag oder Abend.
func slept(d Day) int { return d.Sleep.AsleepMin + d.morningNap }
func avg(v []int) int {
	s := 0
	for _, x := range v {
		s += x
	}
	return s / len(v)
}

// bedtime: Minuten bezogen auf Mitternacht (23:30 = -30), als Ortszeit der Uhr.
func bedtime(s *Sleep) int {
	m := s.t0.Hour()*60 + s.t0.Minute()
	if m >= 12*60 {
		m -= 24 * 60
	}
	return m
}

func buildAdvice(r *Report, group, feel string, goal, target, wakeGoal int, sick bool, now time.Time, loc *time.Location) *Advice {
	now = now.In(loc)
	a := &Advice{Date: r.To, Group: group, Feel: feel, Why: []string{}, Plan: []PlanDay{}, LastWeek: []string{}, Month: []string{}, Patterns: []string{}}
	a.SleepPlan = sleepPlan(r.Days, goal, wakeGoal)
	if group == "" {
		return a
	}
	young := group == "jugend"
	D, n := r.Days, len(r.Days)
	today := time.Date(now.Year(), now.Month(), now.Day(), 12, 0, 0, 0, loc)
	key := func(k int) string { return today.AddDate(0, 0, k).Format(iso) }
	T := trainDays(r.Workouts)
	trained := func(k int) bool { return T[key(k)] != nil }
	fresh := r.DataAgeHours != nil && *r.DataAgeHours <= 36

	// Schlaf und Zustand
	nights := 0
	var last3, wakes []int
	for i := max(0, n-7); i < n; i++ {
		if D[i].Sleep == nil {
			continue
		}
		nights++
		if i >= n-3 {
			last3 = append(last3, slept(D[i]))
		}
		wakes = append(wakes, D[i].Sleep.t1.Hour()*60+D[i].Sleep.t1.Minute())
	}
	night := D[n-1].Sleep
	strain := 0
	// Kurz nach dem Aufwachen liefert die Uhr oft erst einen Teil der Nacht.
	partial := night != nil && now.Sub(night.t1) < 45*time.Minute
	why := func(f string, v ...any) { a.Why = append(a.Why, fmt.Sprintf(f, v...)) }
	if night != nil {
		x := slept(D[n-1])
		switch {
		case partial && x < goal-30:
			why("Bisher sind %s Schlaf erfasst. Der Wert kann sich noch ändern.", hm(x))
		case x < 300:
			strain += 2
			why("Du hast nur %s geschlafen.", hm(x))
		case x < goal-90:
			strain++
			why("Mit %s hast du deutlich weniger geschlafen als dein Ziel von %s.", hm(x), hm(goal))
		case len(last3) >= 2 && avg(last3) < goal-60:
			strain++
			why("Die letzten Nächte waren mit durchschnittlich %s eher kurz.", hm(avg(last3)))
		case x >= goal-30:
			why("Du hast letzte Nacht mit %s genug geschlafen.", hm(x))
		default:
			why("Du hast %s geschlafen, etwas weniger als dein Ziel.", hm(x))
		}
		body, known := 0, false
		if night.HRV != nil && r.HRV.Low != nil {
			known = true
			if *night.HRV < *r.HRV.Low {
				body++
			}
		}
		if night.HRAvg != nil && r.SleepHR.High != nil {
			known = true
			if float64(*night.HRAvg) > *r.SleepHR.High {
				body++
			}
		}
		strain += body
		switch {
		case body == 2:
			why("Dein Körper wirkte nachts deutlich angespannter als üblich.")
		case body == 1:
			why("Dein Körper wirkte nachts etwas angespannter als üblich.")
		case known:
			why("Dein Körper wirkte nachts wie üblich.")
		}
	}
	switch feel {
	case "muede":
		strain++
		why("Du fühlst dich müde.")
	case "fit":
		why("Du fühlst dich fit.")
	}

	// Training
	s28, hardRecent, first := 0, false, key(0)
	for k := range T {
		first = min(first, k)
	}
	for k := 0; k < 28; k++ {
		if trained(-k) {
			s28++
			hardRecent = hardRecent || k > 0 && k <= 2 && T[key(-k)].hard
		}
	}
	returning := s28 < 4
	pause := 0 // Tage zwischen der letzten Trainingsphase und dem Wiedereinstieg
	if returning {
		var ks []string
		for k := range T {
			ks = append(ks, k)
		}
		sort.Strings(ks)
		for i := len(ks) - 1; i > 0 && ks[i] > key(-14); i-- {
			p, _ := time.Parse(iso, ks[i-1])
			c, _ := time.Parse(iso, ks[i])
			pause = max(pause, int(math.Round(c.Sub(p).Hours()/24)))
		}
	}
	wd := (int(today.Weekday()) + 6) % 7 // Montag = 0
	doneWeek, strengthWeek := 0, 0
	for k := -wd; k <= 0; k++ {
		if trained(k) {
			doneWeek++
			if T[key(k)].strength {
				strengthWeek++
			}
		}
	}
	// Über den Tag verteilte Übungen sind Krafttraining: Wer sie macht, braucht
	// keinen zusätzlichen Kraftvorschlag.
	for k := -wd; k <= 0; k++ {
		if repTotal(D[n-1+k]) >= 30 && !(trained(k) && T[key(k)].strength) {
			strengthWeek++
		}
	}
	sum := func(a, b int) (m int) { // Tage a..b rückwärts, beide eingeschlossen
		for k := a; k <= b; k++ {
			if trained(-k) {
				m += T[key(-k)].min
			}
		}
		return
	}
	week, base := sum(1, 7), sum(8, 35)/4
	jump := base >= 60 && week > base*3/2
	lvl := 2
	if strain >= 3 {
		lvl = 0
	} else if strain > 0 {
		lvl = 1
	}
	limit := func(m int) { lvl = min(lvl, m) }
	walkOnly := false
	a.DoneWeek, a.Target = doneWeek, target
	if trained(-1) {
		limit(1)
		walkOnly = true
		if T[key(-1)].hard {
			why("Gestern hast du fordernd trainiert. Heute tut dir etwas Leichtes gut.")
		} else {
			why("Gestern hast du schon trainiert.")
		}
	} else if hardRecent {
		limit(1)
		why("Vorgestern hast du fordernd trainiert.")
	}
	if rec := lastRecovery(r.Workouts, now); rec >= 12 && !trained(-1) {
		limit(1)
		why("Die Uhr rechnet nach deinem letzten Training noch mit Erholungszeit.")
	}
	if jump {
		limit(1)
		why("Du warst in den letzten 7 Tagen deutlich mehr aktiv als gewohnt.")
	}
	if returning && !young {
		limit(1)
		if pause >= 14 {
			why("Du steigst nach einer Pause von rund %d Wochen wieder ein. Dein Körper braucht etwas Zeit.", int(math.Round(float64(pause)/7)))
		} else {
			why("Es sind nur wenige Trainings aufgezeichnet. Darum beginnt der Plan vorsichtig.")
		}
	}
	if !young && doneWeek >= target && !trained(0) {
		limit(1)
		walkOnly = true
		why("Dein Wochenziel ist schon geschafft.")
	}
	if !fresh {
		limit(1)
	}
	if sick {
		limit(1)
		why("Du warst in den letzten Tagen krank oder hattest Schmerzen. Steig locker wieder ein.")
	}
	if !young && lvl == 2 && feel == "fit" && strain == 0 && s28 >= 8 && night != nil && r.HRV.Position != "unbekannt" && r.HRV.Position != "unter" {
		lvl = 3
	}

	// Sicherheit der Aussage
	base14 := r.HRV.NBase >= 14
	switch {
	case !fresh || night == nil || partial:
		a.Confidence = "gering"
	case nights >= 4 && base14:
		a.Confidence = "gut"
	case nights >= 3:
		a.Confidence = "mittel"
	default:
		a.Confidence = "gering"
	}
	switch {
	case r.DataAgeHours == nil:
		a.Missing = "Es sind noch keine Uhrdaten da."
	case !fresh:
		a.Missing = "Die Uhrdaten sind älter als eineinhalb Tage. Die Empfehlung stützt sich nur auf dein Training und deinen Morgen-Check."
	case night == nil:
		a.Missing = "Die letzte Nacht fehlt. Mit der Uhr im Schlaf wird die Empfehlung genauer."
	case partial:
		a.Missing = "Die letzte Nacht ist noch vorläufig."
	case nights < 3:
		a.Missing = fmt.Sprintf("Erst %s in den letzten 7 Tagen. Mit 3 Nächten wird die Empfehlung genauer.", times(nights, "Nacht", "Nächte"))
	case !base14:
		a.Missing = fmt.Sprintf("Für den Vergleich mit deinem Normalwert fehlen noch %s.", times(14-r.HRV.NBase, "frühere Nacht", "frühere Nächte"))
	}
	cur := now.Hour()*60 + now.Minute()
	late := func(m int) int { return (m + 12*60) % 1440 } // Mittag = 0, damit Mitternacht kein Sprung ist
	if p := a.SleepPlan; p.step >= 0 {
		b := lightsOut(p.step, goal)
		a.Evening = fmt.Sprintf("Für %s Uhr aufstehen mit %s Schlaf: Licht aus gegen %s Uhr.", p.WakeStep, hm(goal), clock(b))
		if (now.Hour() >= 18 || now.Hour() < 3) && late(cur) > late(b) {
			a.Evening = fmt.Sprintf("Für %s Uhr aufstehen am besten jetzt ins Bett. Den Wecker trotzdem nicht verschieben: Eine feste Aufstehzeit stellt den Rhythmus schneller um als Ausschlafen.", p.WakeStep)
		}
	} else if n := len(wakes); n >= 3 {
		sort.Ints(wakes)
		b := lightsOut(wakes[n/2], goal)
		a.Evening = fmt.Sprintf("Mit Licht aus gegen %d:%02d Uhr schaffst du bis zu deiner üblichen Aufstehzeit %s Schlaf.", b/60, b%60, hm(goal))
		if (now.Hour() >= 18 || now.Hour() < 5) && late(cur) > late(b) {
			a.Evening = "Für dein Schlafziel am besten jetzt ins Bett."
		}
	}

	nextKind := func(strength int, easy bool) string {
		if !young && strength < 2 && !walkOnly {
			return "20 Minuten Kraft mit dem eigenen Körpergewicht"
		}
		if easy {
			return "30 Minuten zügig gehen oder locker Rad fahren"
		}
		return "30 bis 40 Minuten Ausdauer, zum Beispiel laufen oder Rad fahren"
	}
	switch {
	case feel == "krank":
		a.Level, a.Title, a.What = "ruhe", "Heute auskurieren", "Kein Training. Trink genug, schlaf viel und steig erst wieder ein, wenn du dich gesund fühlst."
		a.Why = []string{"Du fühlst dich krank. Das zählt mehr als jeder Messwert."}
	case feel == "schmerzen":
		a.Level, a.Title, a.What = "ruhe", "Heute Pause", "Kein Training. Lass es abklären, wenn die Schmerzen stark sind oder bleiben."
		a.Why = []string{"Du hast Schmerzen. Das zählt mehr als jeder Messwert."}
	case trained(0):
		t := T[key(0)]
		a.Level, a.Title = "geschafft", "Für heute reicht es"
		a.What = fmt.Sprintf("%s, %s. Jetzt zählen Essen, Trinken und Schlaf.", strings.Join(unique(t.sports), ", "), hm(t.min))
		walkOnly = true
		if !young {
			a.Tomorrow = "Frei oder freiwillig 30 Minuten zügig gehen, wenn du dich gut fühlst."
		} else {
			a.Tomorrow = "Beweg dich so, wie es dir Spaß macht. Wenn du müde bist, darf es ruhig sein."
		}
	case now.Hour() < 5:
		a.Level, a.Title, a.What = "ruhe", "Jetzt ist Schlafenszeit", "Deine Empfehlung für den Tag kommt am Morgen."
		a.Why = []string{}
	case now.Hour() >= 21:
		a.Level, a.Title, a.What = "ruhe", "Heute nichts mehr erzwingen", "Für Training ist es spät. Lass den Tag ruhig ausklingen."
	case young && strain >= 2:
		a.Level, a.Title, a.What = "ruhe", "Heute gemütlich", "Ein Spaziergang oder etwas Ruhiges reicht. Geh heute früh ins Bett."
	case young && lvl <= 1:
		a.Level, a.Title, a.What = "locker", "Heute locker bewegen", "Rad fahren, Ball spielen oder mit jemandem rausgehen. Es muss nicht anstrengend sein."
	case young:
		a.Level, a.Title, a.What = "normal", "Heute rausgehen und bewegen", "Such dir etwas, das Spaß macht. Gut ist etwa eine Stunde über den Tag verteilt. Schulsport und Radweg zählen mit."
	case lvl == 0:
		a.Level, a.Title, a.What = "ruhe", "Heute ist ein Ruhetag", "Höchstens 15 bis 20 Minuten spazieren gehen. Kein Training."
	case walkOnly:
		a.Level, a.Title, a.What = "locker", "Heute ist Training freiwillig", "Wenn du magst: 30 Minuten zügig gehen, so locker, dass du in ganzen Sätzen sprechen kannst."
	case lvl == 1:
		k := nextKind(strengthWeek, true)
		a.Level, a.Title = "locker", "Heute locker"
		a.What = k + ", so locker, dass du in ganzen Sätzen sprechen kannst."
		if strings.Contains(k, "Kraft") {
			a.What = k + ". Hör auf, solange du noch zwei bis drei Wiederholungen schaffen würdest."
		}
	case lvl == 3:
		a.Level, a.Title, a.What = "fordernd", "Heute darf es fordernd sein", "10 Minuten locker einlaufen, dann 4-mal 3 Minuten zügig (nur kurze Sätze möglich) mit je 2 Minuten locker, danach 10 Minuten auslaufen. Normales Training ist genauso in Ordnung."
	default:
		a.Level, a.Title, a.What = "normal", "Heute normal trainieren", nextKind(strengthWeek, false)+". Du solltest dich noch unterhalten können."
		if strengthWeek < 2 {
			a.What = nextKind(strengthWeek, false) + ", dazu 10 Minuten gehen zum Aufwärmen."
		}
	}
	if feel == "krank" || feel == "schmerzen" {
		a.Safety = "Bei Brustschmerz, Atemnot oder Ohnmacht sofort den Notruf 112 wählen."
		if young {
			a.Safety = "Sag deinen Eltern Bescheid. " + a.Safety
		}
	}

	// Woche: verpasste Einheiten werden nicht nachgeholt.
	if young {
		act := 0
		for k := -wd; k <= 0; k++ {
			if trained(k) {
				act++
			}
		}
		a.WeekTitle = fmt.Sprintf("Diese Woche an %s mit Training. Bewegung ohne Uhr zählt auch.", times(act, "Tag", "Tagen"))
	} else if doneWeek >= target {
		a.WeekTitle = fmt.Sprintf("Wochenziel geschafft: %s. Mehr ist freiwillig.", times(doneWeek, "Einheit", "Einheiten"))
	} else {
		a.WeekTitle = fmt.Sprintf("%d von %d Einheiten geschafft.", doneWeek, target)
	}
	left, str := target-doneWeek, strengthWeek
	ill := feel == "krank" || feel == "schmerzen"
	prev := false
	for k := -wd; k <= 6-wd; k++ {
		p := PlanDay{Date: key(k), State: "frei", Text: "frei"}
		hit := false
		switch t := T[key(k)]; {
		case t != nil:
			p.State, p.Text = "geschafft", strings.Join(unique(t.sports), ", ")+", "+hm(t.min)
			hit = true
		case k < 0:
			p.State, p.Text = "vorbei", "kein Training"
		case young:
			p.Text = "offen"
		case k == 0 && (a.Level == "ruhe" || walkOnly):
			p.Text = "Erholung"
		case ill:
			p.Text = "offen, je nach Befinden"
		case left > 0 && !prev:
			p.State, hit = "vorschlag", true
			left--
			if str < 2 {
				p.Text = "20 Minuten Kraft"
				str++
			} else if returning {
				p.Text = "30 Minuten locker, gehen oder Rad"
			} else {
				p.Text = "30 bis 40 Minuten Ausdauer"
			}
			if k == 0 && a.Level == "fordernd" {
				p.Text = "fordernde Ausdauereinheit"
			}
		}
		prev = hit
		a.Plan = append(a.Plan, p)
	}

	// Letzte Woche
	at := func(k int) *Day { // Tag relativ zu heute
		if i := n - 1 + k; i >= 0 && i < n {
			return &D[i]
		}
		return nil
	}
	var sl, beds, ups, effs []int
	cnt, mins := 0, 0
	for k := -wd - 7; k < -wd; k++ {
		if t := T[key(k)]; t != nil {
			cnt++
			mins += t.min
		}
		if d := at(k); d != nil && d.Sleep != nil {
			sl = append(sl, slept(*d))
			beds = append(beds, bedtime(d.Sleep))
			ups = append(ups, wakeMin(d.Sleep))
			if d.Sleep.EffPct != nil {
				effs = append(effs, *d.Sleep.EffPct)
			}
		}
	}
	line := func(dst *[]string, f string, v ...any) { *dst = append(*dst, fmt.Sprintf(f, v...)) }
	if cnt == 0 {
		line(&a.LastWeek, "Kein Training aufgezeichnet.")
	} else {
		cmp := ""
		if first <= key(-wd-35) {
			if b := sum(wd+8, wd+35) / 4; b >= 30 {
				cmp = ", ähnlich viel wie in den vier Wochen davor"
				if mins > b*5/4 {
					cmp = ", mehr als in den vier Wochen davor"
				} else if mins < b*3/4 {
					cmp = ", weniger als in den vier Wochen davor"
				}
			}
		}
		line(&a.LastWeek, "%s, zusammen %s%s.", times(cnt, "Trainingstag", "Trainingstage"), hm(mins), cmp)
	}
	reps := map[string]int{}
	for k := -wd - 7; k < -wd; k++ {
		if d := at(k); d != nil {
			for e, v := range d.Reps {
				reps[e] += v
			}
		}
	}
	var parts []string
	for _, e := range exercises {
		if reps[e] > 0 {
			parts = append(parts, fmt.Sprintf("%d %s", reps[e], exerciseName[e]))
		}
	}
	if len(parts) > 0 {
		line(&a.LastWeek, "Zwischendurch: %s.", strings.Join(parts, ", "))
	}
	irregular, short := false, false
	if len(sl) >= 3 {
		short = avg(sl) < goal-45
		line(&a.LastWeek, "Schlaf im Schnitt %s (%d von 7 Nächten erfasst).", hm(avg(sl)), len(sl))
	} else if len(sl) == 0 {
		line(&a.LastWeek, "Keine Nacht erfasst, daher keine Aussage zum Schlaf.")
	} else {
		line(&a.LastWeek, "Nur %d von 7 Nächten erfasst, zu wenig für eine Aussage zum Schlaf.", len(sl))
	}
	if len(beds) >= 4 {
		sort.Ints(beds)
		if sp := beds[len(beds)-1] - beds[0]; sp > 120 {
			irregular = true
			line(&a.LastWeek, "Deine Einschlafzeiten lagen bis zu %s auseinander.", hm(sp))
		} else {
			line(&a.LastWeek, "Du bist recht regelmäßig ins Bett gegangen.")
		}
	}
	wakeIrregular, lowEfficiency := false, false
	if len(ups) >= 4 {
		sort.Ints(ups)
		if sp := ups[len(ups)-1] - ups[0]; sp > 90 {
			wakeIrregular = true
			line(&a.LastWeek, "Deine Aufwachzeiten lagen bis zu %s auseinander.", hm(sp))
		} else {
			line(&a.LastWeek, "Du bist recht regelmäßig aufgestanden.")
		}
	}
	if len(effs) >= 3 {
		e := avg(effs)
		lowEfficiency = e < lowEff
		line(&a.LastWeek, "Von der Zeit im Bett hast du im Schnitt %d %% geschlafen.", e)
	}
	planned := wakeGoal >= 0
	switch {
	case len(sl) < 3:
		a.Focus = "Trag die Uhr nachts, wenn du möchtest. Drei Nächte reichen für genauere Empfehlungen."
	case planned && lowEfficiency:
		a.Focus = "Du liegst oft wach im Bett. Geh erst, wenn du wirklich müde bist, und steh trotzdem zur festen Zeit auf."
	case planned && wakeIrregular:
		a.Focus = "Steh jeden Tag zur gleichen Zeit auf, auch am Wochenende."
	case short:
		a.Focus = "Geh an zwei Abenden eine halbe Stunde früher ins Bett."
	case irregular:
		a.Focus = "Geh an den meisten Abenden ungefähr zur gleichen Zeit ins Bett."
	case young:
		a.Focus = "Verabrede dich einmal zu etwas, bei dem ihr euch bewegt."
	case cnt < target:
		a.Focus = "Such dir für die nächste Einheit schon heute einen festen Zeitpunkt aus."
	default:
		a.Focus = "Weiter so. Ändere nichts Großes."
	}

	// 30 Tage im Vergleich zu den 30 davor
	count := func(from, to int) (days, min int) {
		for k := from; k <= to; k++ {
			if t := T[key(-k)]; t != nil {
				days++
				min += t.min
			}
		}
		return
	}
	d1, m1 := count(0, 29)
	d2, m2 := count(30, 59)
	if first > key(-59) && d1 > 0 {
		line(&a.Month, "Training: an %s (%s). Für den Vormonat fehlen Daten.", times(d1, "Tag", "Tagen"), hm(m1))
	} else if d1 > 0 || d2 > 0 {
		line(&a.Month, "Training: an %s (%s), in den 30 Tagen davor an %s (%s).", times(d1, "Tag", "Tagen"), hm(m1), times(d2, "Tag", "Tagen"), hm(m2))
	}
	monthSleep := func(from, to int) (v []int) {
		for k := from; k <= to; k++ {
			if d := at(-k); d != nil && d.Sleep != nil {
				v = append(v, slept(*d))
			}
		}
		return
	}
	x1, x2 := monthSleep(0, 29), monthSleep(30, 59)
	switch {
	case len(x1) >= 10 && len(x2) >= 10:
		line(&a.Month, "Schlaf: im Schnitt %s, davor %s.", hm(avg(x1)), hm(avg(x2)))
	case len(x1) >= 10:
		line(&a.Month, "Schlaf: im Schnitt %s. Für den Vormonat fehlen Nächte.", hm(avg(x1)))
	default:
		line(&a.Month, "Schlaf: erst %d von 30 Nächten erfasst, für einen Monatstrend sind 10 nötig.", len(x1))
	}

	// Beobachtete Zusammenhänge: nur Tage, an denen die Uhr ausreichend getragen wurde.
	var yes, no []float64
	for i := 0; i+1 < n; i++ {
		if D[i+1].Sleep == nil {
			continue
		}
		if T[D[i].Date] != nil {
			yes = append(yes, float64(D[i+1].Sleep.AsleepMin))
		} else if D[i].Complete {
			no = append(no, float64(D[i+1].Sleep.AsleepMin))
		}
	}
	if len(yes) >= 10 && len(no) >= 10 {
		diff, clear := compare(no, yes, 15)
		switch {
		case clear && diff > 0:
			line(&a.Patterns, "Nach Trainingstagen hast du im Schnitt %.0f Minuten länger geschlafen (%d und %d Nächte verglichen).", diff, len(yes), len(no))
		case clear:
			line(&a.Patterns, "Nach Trainingstagen hast du im Schnitt %.0f Minuten kürzer geschlafen (%d und %d Nächte verglichen).", -diff, len(yes), len(no))
		default:
			line(&a.Patterns, "Zwischen Training und Schlafdauer zeigt sich kein klarer Unterschied (%d und %d Nächte verglichen).", len(yes), len(no))
		}
	} else {
		line(&a.Patterns, "Für Zusammenhänge zwischen Training und Schlaf fehlen noch Vergleichsnächte: %d nach Training, %d ohne. Nötig sind je 10.", len(yes), len(no))
	}
	if p := a.SleepPlan; p.WeekendShift != nil {
		switch x := *p.WeekendShift; {
		case x >= 60:
			line(&a.Patterns, "Am Wochenende stehst du im Schnitt %s später auf als unter der Woche. Das verschiebt deinen Rhythmus jede Woche neu.", hm(x))
		case x <= -60:
			line(&a.Patterns, "Am Wochenende stehst du im Schnitt %s früher auf als unter der Woche.", hm(-x))
		default:
			line(&a.Patterns, "Unter der Woche und am Wochenende stehst du ungefähr zur gleichen Zeit auf.")
		}
	}
	line(&a.Patterns, "%s", feelPattern(D, r.feels, goal))
	if !young { // Jugendliche: keine Analyse von Trainingszeiten
		a.Patterns = append(a.Patterns, latePatterns(D, r.Workouts, T, loc)...)
	}
	a.Patterns = append(a.Patterns, repPatterns(D, func(d string) bool { return T[d] != nil && T[d].hard })...)
	return a
}

// lastRecovery: verbleibende Stunden der von Suunto geschätzten Erholungszeit.
func lastRecovery(ws []Workout, now time.Time) float64 {
	left := 0.0
	for _, w := range ws {
		end := time.UnixMilli(w.startMillis).Add(time.Duration(w.Minutes) * time.Minute)
		left = max(left, w.RecoveryH-now.Sub(end).Hours())
	}
	return left
}

func unique(v []string) (out []string) {
	seen := map[string]bool{}
	for _, x := range v {
		if !seen[x] {
			seen[x] = true
			out = append(out, x)
		}
	}
	return
}

func (a *app) advice(uid int64) (*Advice, error) {
	now := a.now()
	r, err := buildReport(a.db, uid, 90, now, a.loc)
	if err != nil {
		return nil, err
	}
	var group, feel string
	var goal, target, wake int
	if err = a.db.QueryRow(`SELECT age_group,sleep_goal,train_days,wake_goal FROM users WHERE id=?`, uid).Scan(&group, &goal, &target, &wake); err != nil {
		return nil, err
	}
	err = a.db.QueryRow(`SELECT feel FROM checkins WHERE user_id=? AND date=?`, uid, r.To).Scan(&feel)
	if err != nil && err != sql.ErrNoRows {
		return nil, err
	}
	r.feels = map[string]string{}
	rows, err := a.db.Query(`SELECT date,feel FROM checkins WHERE user_id=? AND date>=?`, uid, r.From)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var d, f string
		if err = rows.Scan(&d, &f); err != nil {
			rows.Close()
			return nil, err
		}
		r.feels[d] = f
	}
	rows.Close()
	var sick int
	if err = a.db.QueryRow(`SELECT COUNT(*) FROM checkins WHERE user_id=? AND date<? AND date>=? AND feel IN('krank','schmerzen')`, uid, r.To, now.In(a.loc).AddDate(0, 0, -3).Format(iso)).Scan(&sick); err != nil {
		return nil, err
	}
	return buildAdvice(r, group, feel, goal, target, wake, sick > 0, now, a.loc), nil
}
