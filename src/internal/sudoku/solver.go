package sudoku

import "math/bits"

const allDigits uint16 = 0x3FE

func candidates(b Board, i int) uint16 {
	used := uint16(0)
	row, col := i/9, i%9
	for j := 0; j < 9; j++ {
		used |= 1 << b[row*9+j]
		used |= 1 << b[j*9+col]
	}
	for r := row / 3 * 3; r < row/3*3+3; r++ {
		for c := col / 3 * 3; c < col/3*3+3; c++ {
			used |= 1 << b[r*9+c]
		}
	}
	return allDigits &^ used
}

func solveCount(b Board, limit int) (Board, int) {
	best, mask := -1, uint16(0)
	min := 10
	for i, n := range b {
		if n != 0 {
			continue
		}
		m := candidates(b, i)
		count := bits.OnesCount16(m)
		if count == 0 {
			return Board{}, 0
		}
		if count < min {
			best, mask, min = i, m, count
			if count == 1 {
				break
			}
		}
	}
	if best < 0 {
		return b, 1
	}
	var first Board
	count := 0
	for d := uint8(1); d <= 9; d++ {
		if mask&(1<<d) == 0 {
			continue
		}
		next := b
		next[best] = d
		solved, n := solveCount(next, limit-count)
		if n > 0 && count == 0 {
			first = solved
		}
		count += n
		if count >= limit {
			return first, count
		}
	}
	return first, count
}

func Solve(b Board) (Board, bool) {
	if !b.Valid() {
		return Board{}, false
	}
	s, n := solveCount(b, 1)
	return s, n == 1
}

func SolutionCount(b Board, limit int) int {
	if limit < 1 || !b.Valid() {
		return 0
	}
	_, n := solveCount(b, limit)
	return n
}
