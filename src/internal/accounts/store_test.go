package accounts

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"testing"
	"time"
)

const testSolution = "534678912672195348198342567859761423426853791713924856961537284287419635345286179"

func testGame(id string) Game {
	puzzle := make([]int, 81)
	solution := make([]int, 81)
	values := make([]int, 81)
	for i, cell := range testSolution {
		solution[i] = int(cell - '0')
		puzzle[i] = solution[i]
		values[i] = solution[i]
	}
	puzzle[0], values[0] = 0, 0
	return Game{
		ID: id, Difficulty: "easy", Puzzle: puzzle, Solution: solution, Values: values,
		Notes: make([][]int, 81), Mistakes: 1, Status: "active", StartedAt: time.Now().UnixMilli(), ElapsedMs: 12500,
	}
}

func testStore(t *testing.T) *Store {
	t.Helper()
	store, err := Open(context.Background(), filepath.Join(t.TempDir(), "sudoku.sqlite3"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store
}

func TestSQLiteMigrationsWALForeignKeysAndReopen(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nested", "accounts.sqlite3")
	store, err := Open(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	var version int
	if err := store.db.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil || version != 2 {
		t.Fatalf("schema version=%d err=%v", version, err)
	}
	var journal string
	if err := store.db.QueryRow(`PRAGMA journal_mode`).Scan(&journal); err != nil || journal != "wal" {
		t.Fatalf("journal mode=%q err=%v", journal, err)
	}
	var foreignKeys int
	if err := store.db.QueryRow(`PRAGMA foreign_keys`).Scan(&foreignKeys); err != nil || foreignKeys != 1 {
		t.Fatalf("foreign keys=%d err=%v", foreignKeys, err)
	}
	user, err := store.CreateUser(context.Background(), "Puzzle_User", "encoded")
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	store, err = Open(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if _, _, err := store.UserByName(context.Background(), "puzzle_user"); err != nil {
		t.Fatalf("reopen did not preserve user %d: %v", user.ID, err)
	}
}

func TestSessionMigrationAddsCookieExpiryForExistingDatabase(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "legacy.sqlite3")
	store, err := Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	user, err := store.CreateUser(ctx, "legacy_session", "hash")
	if err != nil {
		t.Fatal(err)
	}
	tokenHash := hashToken("legacy-session-token")
	if err := store.CreateSession(ctx, tokenHash, user.ID, time.Now().Add(24*time.Hour)); err != nil {
		t.Fatal(err)
	}
	if _, err := store.db.Exec(`ALTER TABLE sessions DROP COLUMN cookie_expires_at; DELETE FROM schema_migrations WHERE version=2; PRAGMA user_version=1`); err != nil {
		t.Fatal("prepare version 1 database:", err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	store, err = Open(ctx, path)
	if err != nil {
		t.Fatal("migrate existing database:", err)
	}
	defer store.Close()
	var version int
	if err := store.db.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil || version != 2 {
		t.Fatalf("migrated schema version=%d err=%v", version, err)
	}
	if _, _, refresh, err := store.TouchSession(ctx, tokenHash, time.Now(), sessionTTL, sessionRefreshInterval); err != nil || !refresh {
		t.Fatalf("legacy session was not upgraded and refreshed: refresh=%v err=%v", refresh, err)
	}
}

func TestUsernameCanonicalizationAndPasswordHashing(t *testing.T) {
	store := testStore(t)
	user, err := store.CreateUser(context.Background(), "MiXeD_Name", "hash")
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.UserByName(context.Background(), "mixed_name"); err != nil {
		t.Fatal("case-insensitive lookup failed:", err)
	}
	if _, err := store.CreateUser(context.Background(), "MIXED_NAME", "hash"); !errors.Is(err, ErrUsernameExists) {
		t.Fatalf("duplicate case-folded user err=%v", err)
	}
	hash, err := hashPassword("correct horse battery staple")
	if err != nil {
		t.Fatal(err)
	}
	if hash == "correct horse battery staple" || !verifyPassword(hash, "correct horse battery staple") || verifyPassword(hash, "wrong password") {
		t.Fatal("Argon2id verification failed")
	}
	if user.Username != "MiXeD_Name" {
		t.Fatalf("display username=%q", user.Username)
	}
}

func TestSessionHashExpirationRevocationAndCascadeDelete(t *testing.T) {
	ctx := context.Background()
	store := testStore(t)
	user, err := store.CreateUser(ctx, "sudoku_user", "hash")
	if err != nil {
		t.Fatal(err)
	}
	rawToken := "secret-session-token"
	hashed := hashToken(rawToken)
	if err := store.CreateSession(ctx, hashed, user.ID, time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	var stored []byte
	if err := store.db.QueryRow(`SELECT token_hash FROM sessions WHERE user_id=?`, user.ID).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if string(stored) == rawToken || !equalBytes(stored, hashed) {
		t.Fatal("raw session token was stored")
	}
	if _, err := store.UserForSession(ctx, hashed, time.Now()); err != nil {
		t.Fatal(err)
	}
	if _, err := store.UserForSession(ctx, hashed, time.Now().Add(2*time.Hour)); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expired session err=%v", err)
	}
	if err := store.RevokeSession(ctx, hashed); err != nil {
		t.Fatal(err)
	}
	if _, err := store.UserForSession(ctx, hashed, time.Now()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("revoked session err=%v", err)
	}
	if _, _, _, err := store.TouchSession(ctx, hashed, time.Now(), sessionTTL, sessionRefreshInterval); !errors.Is(err, ErrNotFound) {
		t.Fatalf("revoked session was extended: %v", err)
	}
	if err := store.CreateSession(ctx, hashed, user.ID, time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if err := store.DeleteUser(ctx, user.ID); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := store.db.QueryRow(`SELECT count(*) FROM sessions WHERE user_id=?`, user.ID).Scan(&count); err != nil || count != 0 {
		t.Fatalf("sessions after account deletion=%d err=%v", count, err)
	}
}

func TestSessionSlidingExpiryAndInactivityTimeout(t *testing.T) {
	ctx := context.Background()
	store := testStore(t)
	user, err := store.CreateUser(ctx, "sliding_session", "hash")
	if err != nil {
		t.Fatal(err)
	}
	tokenHash := hashToken("sliding-session-token")
	start := time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)
	if err := store.CreateSession(ctx, tokenHash, user.ID, start.Add(sessionTTL)); err != nil {
		t.Fatal(err)
	}

	earlyUse := start.Add(5 * 24 * time.Hour)
	_, cookieExpiry, refreshed, err := store.TouchSession(ctx, tokenHash, earlyUse, sessionTTL, sessionRefreshInterval)
	if err != nil || refreshed || !cookieExpiry.Equal(start.Add(sessionTTL)) {
		t.Fatalf("early use refreshed cookie: expiry=%v refreshed=%v err=%v", cookieExpiry, refreshed, err)
	}
	var sessionExpiry int64
	if err := store.db.QueryRow(`SELECT expires_at FROM sessions WHERE token_hash=?`, tokenHash).Scan(&sessionExpiry); err != nil {
		t.Fatal(err)
	}
	if got := time.UnixMilli(sessionExpiry); !got.Equal(start.Add(sessionTTL)) {
		t.Fatalf("session expiry changed without a cookie renewal: got=%v want=%v", got, start.Add(sessionTTL))
	}

	firstRenewal := start.Add(8 * 24 * time.Hour)
	_, cookieExpiry, refreshed, err = store.TouchSession(ctx, tokenHash, firstRenewal, sessionTTL, sessionRefreshInterval)
	if err != nil || !refreshed || !cookieExpiry.Equal(firstRenewal.Add(sessionTTL)) {
		t.Fatalf("first sliding renewal expiry=%v refreshed=%v err=%v", cookieExpiry, refreshed, err)
	}
	var renewedExpiry int64
	if err := store.db.QueryRow(`SELECT expires_at FROM sessions WHERE token_hash=?`, tokenHash).Scan(&renewedExpiry); err != nil {
		t.Fatal(err)
	}
	if got := time.UnixMilli(renewedExpiry); !got.Equal(cookieExpiry) {
		t.Fatalf("cookie and server expiry differ: cookie=%v session=%v", cookieExpiry, got)
	}

	nearCookieExpiry := firstRenewal.Add(15 * 24 * time.Hour)
	_, cookieExpiry, refreshed, err = store.TouchSession(ctx, tokenHash, nearCookieExpiry, sessionTTL, sessionRefreshInterval)
	if err != nil || !refreshed || !cookieExpiry.Equal(nearCookieExpiry.Add(sessionTTL)) {
		t.Fatalf("cookie renewal expiry=%v refreshed=%v err=%v", cookieExpiry, refreshed, err)
	}

	for day := 30; day <= 597; day += 7 {
		if _, _, _, err := store.TouchSession(ctx, tokenHash, start.Add(time.Duration(day)*24*time.Hour), sessionTTL, sessionRefreshInterval); err != nil {
			t.Fatalf("session expired during regular active use at day %d: %v", day, err)
		}
	}
	activeUse := start.Add(600 * 24 * time.Hour)
	_, cookieExpiry, refreshed, err = store.TouchSession(ctx, tokenHash, activeUse, sessionTTL, sessionRefreshInterval)
	if err != nil || refreshed {
		t.Fatalf("session expired despite recent use: %v", err)
	}
	inactiveExpiry := cookieExpiry
	if _, _, _, err := store.TouchSession(ctx, tokenHash, inactiveExpiry, sessionTTL, sessionRefreshInterval); !errors.Is(err, ErrNotFound) {
		t.Fatalf("session survived its inactivity expiry: %v", err)
	}
}

func TestImportsAreIdempotentAndDoNotReplaceExistingGames(t *testing.T) {
	ctx := context.Background()
	store := testStore(t)
	user, err := store.CreateUser(ctx, "import_user", "hash")
	if err != nil {
		t.Fatal(err)
	}
	stats := json.RawMessage(`{"played":2,"won":1}`)
	game := testGame("game-import-0001")
	inserted, err := store.PutImport(ctx, user.ID, "local-import-00000001", stats, []Game{game})
	if err != nil || !inserted {
		t.Fatalf("first import inserted=%v err=%v", inserted, err)
	}
	game.Mistakes = 2
	inserted, err = store.PutImport(ctx, user.ID, "local-import-00000001", stats, []Game{game})
	if err != nil || inserted {
		t.Fatalf("repeat import inserted=%v err=%v", inserted, err)
	}
	snapshot, err := store.Snapshot(ctx, user.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshot.Games) != 1 || snapshot.Games[0].Mistakes != 1 || len(snapshot.LegacyStats) != 1 {
		t.Fatalf("repeat import changed remote data: %+v", snapshot)
	}
}

func TestCompletedGamesAggregateIdempotentlyWithLegacyStatistics(t *testing.T) {
	ctx := context.Background()
	store := testStore(t)
	user, err := store.CreateUser(ctx, "stats_user", "hash")
	if err != nil {
		t.Fatal(err)
	}
	legacyGame := testGame("game-legacy-0001")
	legacyGame.Values = append([]int(nil), legacyGame.Solution...)
	legacyGame.Status = "won"
	legacyGame.ElapsedMs = 9000
	newGame := testGame("game-new-000001")
	newGame.Values = append([]int(nil), newGame.Solution...)
	newGame.Status = "won"
	newGame.ElapsedMs = 7000
	rawStats := json.RawMessage(`{"played":1,"won":1,"lost":0,"best":{"easy":9000},"totals":{"easy":9000},"counts":{"easy":1},"completedIds":["game-legacy-0001"]}`)
	if _, err := store.PutImport(ctx, user.ID, "legacy-import-stats01", rawStats, []Game{legacyGame, newGame}); err != nil {
		t.Fatal(err)
	}
	snapshot, err := store.Snapshot(ctx, user.ID)
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.Stats.Played != 2 || snapshot.Stats.Won != 2 || snapshot.Stats.Best["easy"] != 7000 || snapshot.Stats.Counts["easy"] != 2 || snapshot.Stats.Totals["easy"] != 16000 {
		t.Fatalf("unexpected stats aggregate: %+v", snapshot.Stats)
	}
	if _, err := store.PutImport(ctx, user.ID, "legacy-import-stats01", rawStats, []Game{legacyGame, newGame}); err != nil {
		t.Fatal(err)
	}
	snapshot, err = store.Snapshot(ctx, user.ID)
	if err != nil || snapshot.Stats.Played != 2 || snapshot.Stats.Won != 2 {
		t.Fatalf("repeat aggregation stats=%+v err=%v", snapshot.Stats, err)
	}
}

func TestImportedStatisticsNormalizeLegacyFractionalTimeValues(t *testing.T) {
	store := testStore(t)
	user, err := store.CreateUser(context.Background(), "fractional_stats_user", "hash")
	if err != nil {
		t.Fatal(err)
	}
	legacy := json.RawMessage(`{"played":1,"won":1,"best":{"easy":144096.80000000447},"totals":{"easy":144096.80000000447},"counts":{"easy":1}}`)
	if _, err := store.PutImport(context.Background(), user.ID, "fractional-stats-import-01", legacy, nil); err != nil {
		t.Fatal(err)
	}
	snapshot, err := store.Snapshot(context.Background(), user.ID)
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.Stats.Best["easy"] != 144096 || snapshot.Stats.Totals["easy"] != 144096 {
		t.Fatalf("fractional legacy statistics were not normalized: %+v", snapshot.Stats)
	}
}

func TestLeasesAndCompareAndSwapPreventCrossDeviceOverwrite(t *testing.T) {
	ctx := context.Background()
	store := testStore(t)
	user, err := store.CreateUser(ctx, "lease_user", "hash")
	if err != nil {
		t.Fatal(err)
	}
	game := testGame("game-lease-0001")
	leaseA := hashToken("lease-token-a")
	if _, err := store.AcquireLease(ctx, user.ID, game.ID, "device-one-0001", leaseA, time.Minute, false); err != nil {
		t.Fatal(err)
	}
	if _, err := store.PutGame(ctx, user.ID, game, 0, "device-one-0001", leaseA); err != nil {
		t.Fatal(err)
	}
	if expires, err := store.AcquireLease(ctx, user.ID, game.ID, "device-two-0001", hashToken("lease-token-b"), time.Minute, false); !errors.Is(err, ErrLeaseHeld) || expires.IsZero() {
		t.Fatalf("second device acquire expires=%v err=%v", expires, err)
	}
	leaseB := hashToken("lease-token-c")
	if _, err := store.AcquireLease(ctx, user.ID, game.ID, "device-two-0001", leaseB, time.Minute, true); err != nil {
		t.Fatal("explicit takeover failed:", err)
	}
	game.Mistakes = 2
	if _, err := store.PutGame(ctx, user.ID, game, 1, "device-one-0001", leaseA); !errors.Is(err, ErrLeaseRequired) {
		t.Fatalf("old device retained lease: %v", err)
	}
	if _, err := store.PutGame(ctx, user.ID, game, 0, "device-two-0001", leaseB); !errors.Is(err, ErrConflict) {
		t.Fatalf("stale version did not conflict: %v", err)
	}
	updated, err := store.PutGame(ctx, user.ID, game, 1, "device-two-0001", leaseB)
	if err != nil || updated.Version != 2 || updated.Mistakes != 2 {
		t.Fatalf("CAS update=%+v err=%v", updated, err)
	}
}

func TestGameValidationRejectsTamperedPayloads(t *testing.T) {
	game := testGame("game-valid-0001")
	if err := ValidateGame(game); err != nil {
		t.Fatal(err)
	}
	bad := game
	bad.Solution = append([]int(nil), game.Solution...)
	bad.Solution[1] = bad.Solution[0]
	if err := ValidateGame(bad); err == nil {
		t.Fatal("accepted invalid solution")
	}
	bad = game
	bad.Notes = append([][]int(nil), game.Notes...)
	bad.Notes[0] = []int{10}
	if err := ValidateGame(bad); err == nil {
		t.Fatal("accepted invalid candidate")
	}
}
