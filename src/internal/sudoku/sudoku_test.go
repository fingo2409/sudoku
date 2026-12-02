package sudoku

import "testing"

func TestSolveAndUniqueness(t *testing.T) {
	b, err := ParseBoard("53..7....6..195....98....6.8...6...34..8.3..17...2...6.6....28....419..5....8..79")
	if err != nil {
		t.Fatal(err)
	}
	solved, ok := Solve(b)
	if !ok || !solved.Complete() {
		t.Fatalf("solver failed: %s", solved.String())
	}
	if got := SolutionCount(b, 2); got != 1 {
		t.Fatalf("solutions=%d, want 1", got)
	}
	if !solved.Valid() {
		t.Fatal("solution violates rules")
	}
}

func TestInvalidBoardsAndDifficulty(t *testing.T) {
	if _, err := ParseDifficulty("impossible"); err == nil {
		t.Fatal("unknown difficulty accepted")
	}
	if _, err := ParseBoard("123"); err == nil {
		t.Fatal("short board accepted")
	}
	b := Board{}
	b[0] = 1
	b[1] = 1
	if b.Valid() {
		t.Fatal("duplicate row value accepted")
	}
}

func TestGenerateAllDifficulties(t *testing.T) {
	for _, d := range Difficulties {
		t.Run(string(d), func(t *testing.T) {
			seen := make(map[string]bool)
			for i := 0; i < 3; i++ {
				p, err := Generate(d)
				if err != nil {
					t.Fatal(err)
				}
				if !p.Puzzle.Valid() || !p.Solution.Complete() {
					t.Fatal("invalid generated board")
				}
				if got := SolutionCount(p.Puzzle, 2); got != 1 {
					t.Fatalf("solution count=%d", got)
				}
				if p.Puzzle == p.Solution {
					t.Fatal("generator returned completed grid")
				}
				if seen[p.Puzzle.String()] {
					t.Fatal("generator repeated a puzzle")
				}
				seen[p.Puzzle.String()] = true
				if p.Difficulty != d {
					t.Fatalf("measured difficulty=%s, requested=%s", p.Difficulty, d)
				}
			}
		})
	}
}
