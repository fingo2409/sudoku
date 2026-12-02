package accounts

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"sudoku/internal/sudoku"

	_ "modernc.org/sqlite"
)

var (
	ErrNotFound       = errors.New("account data not found")
	ErrConflict       = errors.New("sync version conflict")
	ErrLeaseHeld      = errors.New("game is active on another device")
	ErrLeaseRequired  = errors.New("active game lease required")
	ErrUsernameExists = errors.New("username already exists")
	ErrInvalidImport  = errors.New("invalid import")
	ErrInvalidGame    = errors.New("invalid game state")
)

type Store struct{ db *sql.DB }

type User struct {
	ID         int64  `json:"-"`
	Username   string `json:"username"`
	AccountKey string `json:"accountKey"`
}

type Game struct {
	ID         string  `json:"id"`
	Difficulty string  `json:"difficulty"`
	Puzzle     []int   `json:"puzzle"`
	Solution   []int   `json:"solution"`
	Values     []int   `json:"values"`
	Notes      [][]int `json:"notes"`
	Mistakes   int     `json:"mistakes"`
	Status     string  `json:"status"`
	StartedAt  int64   `json:"startedAt"`
	ElapsedMs  int64   `json:"elapsedMs"`
	UpdatedAt  int64   `json:"updatedAt"`
	Version    int64   `json:"version"`
}

const maxElapsedMs int64 = int64((100 * 365 * 24 * time.Hour) / time.Millisecond)

func (game *Game) UnmarshalJSON(data []byte) error {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return err
	}
	var elapsed int64
	if raw, ok := fields["elapsedMs"]; ok {
		parsed, err := parseMilliseconds(raw)
		if err != nil {
			return fmt.Errorf("elapsedMs: %w", err)
		}
		elapsed = parsed
	}
	delete(fields, "elapsedMs")
	// Undo history was removed from the game schema; ignore it in older local saves.
	delete(fields, "history")
	compatible, err := json.Marshal(fields)
	if err != nil {
		return err
	}
	type gameAlias Game
	decoder := json.NewDecoder(bytes.NewReader(compatible))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode((*gameAlias)(game)); err != nil {
		return err
	}
	game.ElapsedMs = elapsed
	return nil
}

func parseMilliseconds(raw json.RawMessage) (int64, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || (trimmed[0] != '-' && (trimmed[0] < '0' || trimmed[0] > '9')) {
		return 0, errors.New("must be a JSON number")
	}
	var value json.Number
	if err := json.Unmarshal(trimmed, &value); err != nil {
		return 0, errors.New("must be a JSON number")
	}
	parsed, ok := new(big.Rat).SetString(value.String())
	if !ok || parsed.Sign() < 0 || parsed.Cmp(new(big.Rat).SetInt64(maxElapsedMs)) > 0 {
		return 0, errors.New("must be finite, nonnegative, and within the supported range")
	}
	integer := new(big.Int).Quo(parsed.Num(), parsed.Denom())
	if !integer.IsInt64() {
		return 0, errors.New("milliseconds value overflows int64")
	}
	return integer.Int64(), nil
}

type Stats struct {
	Played       int              `json:"played"`
	Won          int              `json:"won"`
	Lost         int              `json:"lost"`
	Best         map[string]int64 `json:"best"`
	Totals       map[string]int64 `json:"totals"`
	Counts       map[string]int   `json:"counts"`
	CompletedIDs []string         `json:"completedIds"`
}

func (stats *Stats) UnmarshalJSON(data []byte) error {
	var raw struct {
		Played       int                        `json:"played"`
		Won          int                        `json:"won"`
		Lost         int                        `json:"lost"`
		Best         map[string]json.RawMessage `json:"best"`
		Totals       map[string]json.RawMessage `json:"totals"`
		Counts       map[string]int             `json:"counts"`
		CompletedIDs []string                   `json:"completedIds"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	best, err := parseMillisecondsMap(raw.Best)
	if err != nil {
		return fmt.Errorf("best: %w", err)
	}
	totals, err := parseMillisecondsMap(raw.Totals)
	if err != nil {
		return fmt.Errorf("totals: %w", err)
	}
	*stats = Stats{
		Played: raw.Played, Won: raw.Won, Lost: raw.Lost,
		Best: best, Totals: totals, Counts: raw.Counts, CompletedIDs: raw.CompletedIDs,
	}
	return nil
}

func parseMillisecondsMap(raw map[string]json.RawMessage) (map[string]int64, error) {
	result := make(map[string]int64, len(raw))
	for key, value := range raw {
		parsed, err := parseMilliseconds(value)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", key, err)
		}
		result[key] = parsed
	}
	return result, nil
}

type LegacyImport struct {
	ImportID string          `json:"importId"`
	Stats    json.RawMessage `json:"stats"`
}

type Snapshot struct {
	Games       []Game            `json:"games"`
	LegacyStats []json.RawMessage `json:"legacyStats"`
	Stats       Stats             `json:"stats"`
}

func Open(ctx context.Context, path string) (*Store, error) {
	if strings.TrimSpace(path) == "" {
		return nil, fmt.Errorf("database path is empty")
	}
	if path != ":memory:" {
		if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
			return nil, fmt.Errorf("create database directory: %w", err)
		}
	}
	dsn := path
	if path != ":memory:" {
		dsn = "file:" + url.PathEscape(path)
	}
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	if _, err = db.ExecContext(ctx, `PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;`); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("configure sqlite: %w", err)
	}
	store := &Store{db: db}
	if err := store.migrate(ctx); err != nil {
		_ = db.Close()
		return nil, err
	}
	return store, nil
}

func (s *Store) Close() error { return s.db.Close() }

func (s *Store) Ping(ctx context.Context) error { return s.db.PingContext(ctx) }

func (s *Store) migrate(ctx context.Context) error {
	var version int
	if err := s.db.QueryRowContext(ctx, `PRAGMA user_version`).Scan(&version); err != nil {
		return fmt.Errorf("read schema version: %w", err)
	}
	if version > 2 {
		return fmt.Errorf("database schema %d is newer than this application", version)
	}
	if version == 0 {
		tx, err := s.db.BeginTx(ctx, nil)
		if err != nil {
			return fmt.Errorf("begin migration: %w", err)
		}
		defer tx.Rollback()
		for _, statement := range []string{
			`CREATE TABLE users (
			id INTEGER PRIMARY KEY,
			account_key TEXT NOT NULL UNIQUE,
			username TEXT NOT NULL,
			username_key TEXT NOT NULL UNIQUE,
			password_hash TEXT NOT NULL,
			created_at INTEGER NOT NULL
		)`,
			`CREATE TABLE sessions (
			token_hash BLOB PRIMARY KEY,
			user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			expires_at INTEGER NOT NULL,
			created_at INTEGER NOT NULL
		)`,
			`CREATE INDEX sessions_user_idx ON sessions(user_id)`,
			`CREATE INDEX sessions_expiry_idx ON sessions(expires_at)`,
			`CREATE TABLE games (
			user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			game_id TEXT NOT NULL,
			payload BLOB NOT NULL,
			version INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			status TEXT NOT NULL,
			PRIMARY KEY(user_id, game_id)
		)`,
			`CREATE INDEX games_status_idx ON games(user_id, status)`,
			`CREATE TABLE game_leases (
			user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			game_id TEXT NOT NULL,
			device_id TEXT NOT NULL,
			token_hash BLOB NOT NULL,
			expires_at INTEGER NOT NULL,
			PRIMARY KEY(user_id, game_id)
		)`,
			`CREATE INDEX leases_expiry_idx ON game_leases(expires_at)`,
			`CREATE TABLE imports (
			user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			import_id TEXT NOT NULL,
			stats BLOB NOT NULL,
			created_at INTEGER NOT NULL,
			PRIMARY KEY(user_id, import_id)
		)`,
			`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)`,
			`INSERT INTO schema_migrations(version, applied_at) VALUES (1, unixepoch())`,
			`PRAGMA user_version = 1`,
		} {
			if _, err := tx.ExecContext(ctx, statement); err != nil {
				return fmt.Errorf("apply migration: %w", err)
			}
		}
		if err := tx.Commit(); err != nil {
			return fmt.Errorf("commit migration: %w", err)
		}
		version = 1
	}
	if version == 1 {
		tx, err := s.db.BeginTx(ctx, nil)
		if err != nil {
			return fmt.Errorf("begin session migration: %w", err)
		}
		defer tx.Rollback()
		for _, statement := range []string{
			`ALTER TABLE sessions ADD COLUMN cookie_expires_at INTEGER NOT NULL DEFAULT 0`,
			`INSERT INTO schema_migrations(version, applied_at) VALUES (2, unixepoch())`,
			`PRAGMA user_version = 2`,
		} {
			if _, err := tx.ExecContext(ctx, statement); err != nil {
				return fmt.Errorf("apply session migration: %w", err)
			}
		}
		if err := tx.Commit(); err != nil {
			return fmt.Errorf("commit session migration: %w", err)
		}
	}
	return nil
}

func CanonicalUsername(username string) (string, string, error) {
	username = strings.TrimSpace(username)
	if len(username) < 3 || len(username) > 32 {
		return "", "", errors.New("invalid username")
	}
	for _, r := range username {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-') {
			return "", "", errors.New("invalid username")
		}
	}
	return username, strings.ToLower(username), nil
}

func (s *Store) CreateUser(ctx context.Context, username, passwordHash string) (User, error) {
	display, key, err := CanonicalUsername(username)
	if err != nil {
		return User{}, err
	}
	accountKey, err := randomToken(16)
	if err != nil {
		return User{}, err
	}
	result, err := s.db.ExecContext(ctx, `INSERT INTO users(account_key,username, username_key, password_hash, created_at) VALUES(?,?,?,?,?)`, accountKey, display, key, passwordHash, time.Now().UnixMilli())
	if err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "unique") {
			return User{}, ErrUsernameExists
		}
		return User{}, err
	}
	id, err := result.LastInsertId()
	return User{ID: id, Username: display, AccountKey: accountKey}, err
}

func (s *Store) UserByName(ctx context.Context, username string) (User, string, error) {
	_, key, err := CanonicalUsername(username)
	if err != nil {
		return User{}, "", ErrNotFound
	}
	var user User
	var hash string
	err = s.db.QueryRowContext(ctx, `SELECT id, username, password_hash, account_key FROM users WHERE username_key = ?`, key).Scan(&user.ID, &user.Username, &hash, &user.AccountKey)
	if errors.Is(err, sql.ErrNoRows) {
		return User{}, "", ErrNotFound
	}
	return user, hash, err
}

func (s *Store) CreateSession(ctx context.Context, tokenHash []byte, userID int64, expires time.Time) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `DELETE FROM sessions WHERE expires_at<=?`, time.Now().UnixMilli()); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO sessions(token_hash,user_id,expires_at,cookie_expires_at,created_at) VALUES(?,?,?,?,?)`, tokenHash, userID, expires.UnixMilli(), expires.UnixMilli(), time.Now().UnixMilli()); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) TouchSession(ctx context.Context, tokenHash []byte, now time.Time, ttl, refreshInterval time.Duration) (User, time.Time, bool, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return User{}, time.Time{}, false, err
	}
	defer tx.Rollback()
	var user User
	var cookieExpiresAt int64
	err = tx.QueryRowContext(ctx, `SELECT u.id,u.username,u.account_key,s.cookie_expires_at FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?`, tokenHash, now.UnixMilli()).Scan(&user.ID, &user.Username, &user.AccountKey, &cookieExpiresAt)
	if errors.Is(err, sql.ErrNoRows) {
		return User{}, time.Time{}, false, ErrNotFound
	}
	if err != nil {
		return User{}, time.Time{}, false, err
	}
	refreshCookie := cookieExpiresAt <= now.Add(ttl-refreshInterval).UnixMilli()
	if refreshCookie {
		newExpiry := time.UnixMilli(now.Add(ttl).UnixMilli())
		_, err = tx.ExecContext(ctx, `UPDATE sessions SET expires_at=?,cookie_expires_at=? WHERE token_hash=? AND expires_at>?`, newExpiry.UnixMilli(), newExpiry.UnixMilli(), tokenHash, now.UnixMilli())
		if err != nil {
			return User{}, time.Time{}, false, err
		}
		if err := tx.Commit(); err != nil {
			return User{}, time.Time{}, false, err
		}
		return user, newExpiry, true, nil
	}
	if err := tx.Commit(); err != nil {
		return User{}, time.Time{}, false, err
	}
	return user, time.UnixMilli(cookieExpiresAt), false, nil
}

func (s *Store) UserForSession(ctx context.Context, tokenHash []byte, now time.Time) (User, error) {
	var user User
	err := s.db.QueryRowContext(ctx, `SELECT u.id,u.username,u.account_key FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?`, tokenHash, now.UnixMilli()).Scan(&user.ID, &user.Username, &user.AccountKey)
	if errors.Is(err, sql.ErrNoRows) {
		return User{}, ErrNotFound
	}
	return user, err
}

func (s *Store) RevokeSession(ctx context.Context, tokenHash []byte) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM sessions WHERE token_hash=?`, tokenHash)
	return err
}

func (s *Store) DeleteUser(ctx context.Context, userID int64) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM users WHERE id=?`, userID)
	return err
}

func (s *Store) PutImport(ctx context.Context, userID int64, importID string, stats json.RawMessage, games []Game) (bool, error) {
	if len(importID) < 16 || len(importID) > 128 || !json.Valid(stats) {
		return false, fmt.Errorf("%w: invalid identifier or statistics JSON", ErrInvalidImport)
	}
	var imported Stats
	if err := json.Unmarshal(stats, &imported); err != nil || imported.Played < 0 || imported.Won < 0 || imported.Lost < 0 || imported.Won+imported.Lost > imported.Played || len(imported.CompletedIDs) > 5000 {
		return false, fmt.Errorf("%w: invalid statistics totals", ErrInvalidImport)
	}
	for _, values := range []map[string]int64{imported.Best, imported.Totals} {
		for difficulty, value := range values {
			if _, err := sudoku.ParseDifficulty(difficulty); err != nil || value < 0 || value > int64((100*365*24*time.Hour)/time.Millisecond) {
				return false, fmt.Errorf("%w: invalid time statistic", ErrInvalidImport)
			}
		}
	}
	for difficulty, value := range imported.Counts {
		if _, err := sudoku.ParseDifficulty(difficulty); err != nil || value < 0 || value > imported.Played {
			return false, fmt.Errorf("%w: invalid count statistic", ErrInvalidImport)
		}
	}
	for _, id := range imported.CompletedIDs {
		if len(id) < 8 || len(id) > 128 {
			return false, fmt.Errorf("%w: invalid completed game identifier", ErrInvalidImport)
		}
	}
	for _, game := range games {
		if err := ValidateGame(game); err != nil {
			return false, fmt.Errorf("%w: game validation failed: %v", ErrInvalidImport, err)
		}
	}
	stats, err := json.Marshal(imported)
	if err != nil {
		return false, fmt.Errorf("normalize imported statistics: %w", err)
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	result, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO imports(user_id,import_id,stats,created_at) VALUES(?,?,?,?)`, userID, importID, stats, time.Now().UnixMilli())
	if err != nil {
		return false, err
	}
	inserted, err := result.RowsAffected()
	if err != nil {
		return false, err
	}
	if inserted == 0 {
		return false, tx.Commit()
	}
	for _, game := range games {
		game.Version = 1
		if game.UpdatedAt == 0 {
			game.UpdatedAt = time.Now().UnixMilli()
		}
		payload, err := json.Marshal(game)
		if err != nil {
			return false, err
		}
		if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO games(user_id,game_id,payload,version,updated_at,status) VALUES(?,?,?,?,?,?)`, userID, game.ID, payload, 1, game.UpdatedAt, game.Status); err != nil {
			return false, err
		}
	}
	return true, tx.Commit()
}

func (s *Store) Snapshot(ctx context.Context, userID int64) (Snapshot, error) {
	result := Snapshot{Games: []Game{}, LegacyStats: []json.RawMessage{}}
	rows, err := s.db.QueryContext(ctx, `SELECT payload,version FROM games WHERE user_id=? ORDER BY updated_at`, userID)
	if err != nil {
		return result, err
	}
	defer rows.Close()
	for rows.Next() {
		var raw []byte
		var version int64
		if err := rows.Scan(&raw, &version); err != nil {
			return result, err
		}
		var game Game
		if err := json.Unmarshal(raw, &game); err != nil {
			return result, err
		}
		game.Version = version
		result.Games = append(result.Games, game)
	}
	if err := rows.Err(); err != nil {
		return result, err
	}
	if err := rows.Close(); err != nil {
		return result, err
	}
	rows, err = s.db.QueryContext(ctx, `SELECT stats FROM imports WHERE user_id=? ORDER BY created_at`, userID)
	if err != nil {
		return result, err
	}
	defer rows.Close()
	for rows.Next() {
		var raw []byte
		if err := rows.Scan(&raw); err != nil {
			return result, err
		}
		result.LegacyStats = append(result.LegacyStats, json.RawMessage(raw))
	}
	if err := rows.Err(); err != nil {
		return result, err
	}
	if err := rows.Close(); err != nil {
		return result, err
	}
	result.Stats, err = s.AggregateStats(ctx, userID)
	return result, err
}

func (s *Store) AggregateStats(ctx context.Context, userID int64) (Stats, error) {
	stats := Stats{Best: map[string]int64{}, Totals: map[string]int64{}, Counts: map[string]int{}, CompletedIDs: []string{}}
	completed := map[string]struct{}{}
	rows, err := s.db.QueryContext(ctx, `SELECT stats FROM imports WHERE user_id=?`, userID)
	if err != nil {
		return stats, err
	}
	for rows.Next() {
		var raw []byte
		if err := rows.Scan(&raw); err != nil {
			rows.Close()
			return stats, err
		}
		var item struct {
			Played       int              `json:"played"`
			Won          int              `json:"won"`
			Lost         int              `json:"lost"`
			Best         map[string]int64 `json:"best"`
			Totals       map[string]int64 `json:"totals"`
			Counts       map[string]int   `json:"counts"`
			CompletedIDs []string         `json:"completedIds"`
		}
		if err := json.Unmarshal(raw, &item); err != nil {
			rows.Close()
			return stats, err
		}
		stats.Played = max(stats.Played, item.Played)
		stats.Won = max(stats.Won, item.Won)
		stats.Lost = max(stats.Lost, item.Lost)
		for _, id := range item.CompletedIDs {
			completed[id] = struct{}{}
		}
		for difficulty, value := range item.Best {
			if value > 0 && (stats.Best[difficulty] == 0 || value < stats.Best[difficulty]) {
				stats.Best[difficulty] = value
			}
		}
		for difficulty, value := range item.Totals {
			stats.Totals[difficulty] = max(stats.Totals[difficulty], value)
		}
		for difficulty, value := range item.Counts {
			stats.Counts[difficulty] = max(stats.Counts[difficulty], value)
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return stats, err
	}
	if err := rows.Close(); err != nil {
		return stats, err
	}
	rows, err = s.db.QueryContext(ctx, `SELECT game_id,payload FROM games WHERE user_id=? AND status IN ('won','lost') ORDER BY updated_at`, userID)
	if err != nil {
		return stats, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var raw []byte
		if err := rows.Scan(&id, &raw); err != nil {
			return stats, err
		}
		stats.CompletedIDs = append(stats.CompletedIDs, id)
		if _, legacyCounted := completed[id]; legacyCounted {
			continue
		}
		var game Game
		if err := json.Unmarshal(raw, &game); err != nil {
			return stats, err
		}
		stats.Played++
		if game.Status == "won" {
			stats.Won++
			if stats.Best[game.Difficulty] == 0 || game.ElapsedMs < stats.Best[game.Difficulty] {
				stats.Best[game.Difficulty] = game.ElapsedMs
			}
			stats.Totals[game.Difficulty] += game.ElapsedMs
			stats.Counts[game.Difficulty]++
		} else {
			stats.Lost++
		}
	}
	if err := rows.Err(); err != nil {
		return stats, err
	}
	for id := range completed {
		stats.CompletedIDs = append(stats.CompletedIDs, id)
	}
	return stats, nil
}

func (s *Store) CurrentGame(ctx context.Context, userID int64, gameID string) (Game, error) {
	var raw []byte
	var version int64
	err := s.db.QueryRowContext(ctx, `SELECT payload,version FROM games WHERE user_id=? AND game_id=?`, userID, gameID).Scan(&raw, &version)
	if errors.Is(err, sql.ErrNoRows) {
		return Game{}, ErrNotFound
	}
	var game Game
	if err != nil {
		return game, err
	}
	if err := json.Unmarshal(raw, &game); err != nil {
		return game, err
	}
	game.Version = version
	return game, nil
}

func (s *Store) PutGame(ctx context.Context, userID int64, game Game, expected int64, deviceID string, leaseHash []byte) (Game, error) {
	if err := ValidateGame(game); err != nil {
		return Game{}, fmt.Errorf("%w: %v", ErrInvalidGame, err)
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Game{}, err
	}
	defer tx.Rollback()
	now := time.Now().UnixMilli()
	if game.Status == "active" {
		var leaseDevice string
		var leaseExpiry int64
		var storedHash []byte
		err := tx.QueryRowContext(ctx, `SELECT device_id,token_hash,expires_at FROM game_leases WHERE user_id=? AND game_id=?`, userID, game.ID).Scan(&leaseDevice, &storedHash, &leaseExpiry)
		if err != nil || leaseDevice != deviceID || leaseExpiry <= now || !equalBytes(storedHash, leaseHash) {
			return Game{}, ErrLeaseRequired
		}
	}
	current, err := s.currentGameTx(ctx, tx, userID, game.ID)
	if errors.Is(err, ErrNotFound) && expected == 0 {
		game.Version = 1
		game.UpdatedAt = now
		payload, _ := json.Marshal(game)
		_, err = tx.ExecContext(ctx, `INSERT INTO games(user_id,game_id,payload,version,updated_at,status) VALUES(?,?,?,?,?,?)`, userID, game.ID, payload, game.Version, now, game.Status)
		if err != nil {
			return Game{}, err
		}
	} else if err != nil {
		return Game{}, err
	} else {
		if current.Version != expected {
			return current, ErrConflict
		}
		game.Version = expected + 1
		game.UpdatedAt = now
		payload, _ := json.Marshal(game)
		result, err := tx.ExecContext(ctx, `UPDATE games SET payload=?,version=?,updated_at=?,status=? WHERE user_id=? AND game_id=? AND version=?`, payload, game.Version, now, game.Status, userID, game.ID, expected)
		if err != nil {
			return Game{}, err
		}
		affected, _ := result.RowsAffected()
		if affected != 1 {
			return current, ErrConflict
		}
	}
	if game.Status != "active" {
		_, _ = tx.ExecContext(ctx, `DELETE FROM game_leases WHERE user_id=? AND game_id=?`, userID, game.ID)
	}
	if err := tx.Commit(); err != nil {
		return Game{}, err
	}
	return game, nil
}

func (s *Store) currentGameTx(ctx context.Context, tx *sql.Tx, userID int64, id string) (Game, error) {
	var raw []byte
	var version int64
	err := tx.QueryRowContext(ctx, `SELECT payload,version FROM games WHERE user_id=? AND game_id=?`, userID, id).Scan(&raw, &version)
	if errors.Is(err, sql.ErrNoRows) {
		return Game{}, ErrNotFound
	}
	var game Game
	if err != nil {
		return game, err
	}
	if err := json.Unmarshal(raw, &game); err != nil {
		return game, err
	}
	game.Version = version
	return game, nil
}

func (s *Store) AcquireLease(ctx context.Context, userID int64, gameID, deviceID string, tokenHash []byte, ttl time.Duration, takeover bool) (time.Time, error) {
	if len(gameID) < 8 || len(gameID) > 128 || len(deviceID) < 8 || len(deviceID) > 128 {
		return time.Time{}, errors.New("invalid lease identity")
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return time.Time{}, err
	}
	defer tx.Rollback()
	now := time.Now()
	expires := now.Add(ttl)
	var oldDevice string
	var oldExpiry int64
	err = tx.QueryRowContext(ctx, `SELECT device_id,expires_at FROM game_leases WHERE user_id=? AND game_id=?`, userID, gameID).Scan(&oldDevice, &oldExpiry)
	if err == nil && oldExpiry > now.UnixMilli() && oldDevice != deviceID && !takeover {
		return time.UnixMilli(oldExpiry), ErrLeaseHeld
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO game_leases(user_id,game_id,device_id,token_hash,expires_at) VALUES(?,?,?,?,?) ON CONFLICT(user_id,game_id) DO UPDATE SET device_id=excluded.device_id,token_hash=excluded.token_hash,expires_at=excluded.expires_at`, userID, gameID, deviceID, tokenHash, expires.UnixMilli()); err != nil {
		return time.Time{}, err
	}
	return expires, tx.Commit()
}

func ValidateGame(game Game) error {
	if len(game.ID) < 8 || len(game.ID) > 128 {
		return errors.New("invalid game id")
	}
	if _, err := sudoku.ParseDifficulty(game.Difficulty); err != nil {
		return errors.New("invalid difficulty")
	}
	if len(game.Puzzle) != 81 || len(game.Solution) != 81 || len(game.Values) != 81 || len(game.Notes) != 81 {
		return errors.New("invalid board dimensions")
	}
	var puzzle, solution sudoku.Board
	for i := 0; i < 81; i++ {
		if game.Puzzle[i] < 0 || game.Puzzle[i] > 9 || game.Solution[i] < 1 || game.Solution[i] > 9 || game.Values[i] < 0 || game.Values[i] > 9 {
			return errors.New("invalid board value")
		}
		puzzle[i], solution[i] = uint8(game.Puzzle[i]), uint8(game.Solution[i])
		if puzzle[i] != 0 && puzzle[i] != solution[i] {
			return errors.New("puzzle does not match solution")
		}
		if puzzle[i] != 0 && game.Values[i] != 0 && game.Values[i] != game.Puzzle[i] {
			return errors.New("given cell was changed")
		}
		for _, note := range game.Notes[i] {
			if note < 1 || note > 9 {
				return errors.New("invalid candidate note")
			}
		}
	}
	if !puzzle.Valid() || !solution.Complete() || sudoku.SolutionCount(puzzle, 2) != 1 {
		return errors.New("invalid or ambiguous puzzle")
	}
	if game.Mistakes < 0 || game.Mistakes > 3 || game.ElapsedMs < 0 || game.ElapsedMs > int64((100*365*24*time.Hour)/time.Millisecond) || game.StartedAt <= 0 || game.StartedAt > time.Now().Add(24*time.Hour).UnixMilli() {
		return errors.New("invalid game metadata")
	}
	if game.Status != "active" && game.Status != "won" && game.Status != "lost" {
		return errors.New("invalid game status")
	}
	if game.Status == "active" && game.Mistakes >= 3 || game.Status == "lost" && game.Mistakes != 3 {
		return errors.New("invalid mistake count")
	}
	if game.Status == "won" {
		for i := range game.Values {
			if game.Values[i] != game.Solution[i] {
				return errors.New("incomplete won game")
			}
		}
	}
	return nil
}

func equalBytes(a, b []byte) bool {
	if len(a) != len(b) {
		return false
	}
	var diff byte
	for i := range a {
		diff |= a[i] ^ b[i]
	}
	return diff == 0
}
