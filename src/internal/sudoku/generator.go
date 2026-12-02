package sudoku

import (
	"crypto/rand"
	"encoding/binary"
	"fmt"
	mathrand "math/rand"
)

type Puzzle struct {
	Puzzle     Board      `json:"puzzle"`
	Solution   Board      `json:"solution"`
	Difficulty Difficulty `json:"difficulty"`
}

var clueTargets = map[Difficulty]int{Easy: 42, Medium: 36, Hard: 30, Expert: 25}

func Generate(d Difficulty) (Puzzle, error) {
	if _, ok := clueTargets[d]; !ok {
		return Puzzle{}, fmt.Errorf("unknown difficulty %q", d)
	}
	var seedBytes [8]byte
	if _, err := rand.Read(seedBytes[:]); err != nil {
		return Puzzle{}, fmt.Errorf("random seed: %w", err)
	}
	rng := mathrand.New(mathrand.NewSource(int64(binary.LittleEndian.Uint64(seedBytes[:]))))
	var fallback Board
	for attempt := 0; attempt < 24; attempt++ {
		solution := randomSolution(rng)
		puzzle := solution
		cells := rng.Perm(81)
		clues := 81
		for _, i := range cells {
			if clues <= clueTargets[d] {
				break
			}
			v := puzzle[i]
			puzzle[i] = 0
			if SolutionCount(puzzle, 2) != 1 {
				puzzle[i] = v
			} else {
				clues--
			}
		}
		if attempt == 0 {
			fallback = puzzle
		}
		if Rate(puzzle) == d {
			return Puzzle{puzzle, solution, d}, nil
		}
	}
	// The bounded fallback remains a valid unique puzzle and reports its measured rating.
	solution, ok := Solve(fallback)
	if !ok {
		return Puzzle{}, fmt.Errorf("internal error: fallback puzzle is unsolvable")
	}
	return Puzzle{Puzzle: fallback, Solution: solution, Difficulty: Rate(fallback)}, nil
}

func randomSolution(rng *mathrand.Rand) Board {
	var b Board
	fillRandom(&b, rng)
	return b
}

func fillRandom(b *Board, rng *mathrand.Rand) bool {
	best, mask, min := -1, uint16(0), 10
	for i, n := range b {
		if n != 0 {
			continue
		}
		m := candidates(*b, i)
		size := bitCount(m)
		if size < min {
			best, mask, min = i, m, size
		}
	}
	if best < 0 {
		return true
	}
	digits := make([]uint8, 0, 9)
	for d := uint8(1); d <= 9; d++ {
		if mask&(1<<d) != 0 {
			digits = append(digits, d)
		}
	}
	rng.Shuffle(len(digits), func(i, j int) { digits[i], digits[j] = digits[j], digits[i] })
	for _, d := range digits {
		b[best] = d
		if fillRandom(b, rng) {
			return true
		}
		b[best] = 0
	}
	return false
}
