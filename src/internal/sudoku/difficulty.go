package sudoku

// Rate applies deterministic logic in increasing order: singles, naked pairs,
// then box/line interactions. Puzzles needing a guess are expert.
func Rate(input Board) Difficulty {
	if !input.Valid() {
		return Expert
	}
	b := input
	clues := 0
	for _, n := range b {
		if n != 0 {
			clues++
		}
	}
	var cand [81]uint16
	for i, n := range b {
		if n == 0 {
			cand[i] = candidates(b, i)
		}
	}
	usedPair, usedAdvanced := false, false
	for steps := 0; steps < 500; steps++ {
		if b.Complete() {
			if usedAdvanced {
				return Hard
			}
			if usedPair {
				return Medium
			}
			// Sparse puzzles solved by singles still need more scanning and are
			// harder to read. Clue count only separates the singles-only tier.
			switch {
			case clues >= 39:
				return Easy
			case clues >= 33:
				return Medium
			case clues >= 27:
				return Hard
			default:
				return Expert
			}
		}
		if placeSingle(&b, &cand) {
			continue
		}
		if eliminatePairs(&b, &cand) {
			usedPair = true
			continue
		}
		if eliminateBoxLines(&b, &cand) {
			usedAdvanced = true
			continue
		}
		return Expert
	}
	return Expert
}

func placeSingle(b *Board, cand *[81]uint16) bool {
	for i, n := range b {
		if n == 0 && bitCount(cand[i]) == 1 {
			put(b, cand, i, firstDigit(cand[i]))
			return true
		}
	}
	for unit := 0; unit < 27; unit++ {
		for d := uint8(1); d <= 9; d++ {
			cell, found := -1, 0
			for _, i := range unitCells(unit) {
				if b[i] == 0 && cand[i]&(1<<d) != 0 {
					cell = i
					found++
				}
			}
			if found == 1 {
				put(b, cand, cell, d)
				return true
			}
		}
	}
	return false
}

func eliminatePairs(b *Board, cand *[81]uint16) bool {
	for unit := 0; unit < 27; unit++ {
		cells := unitCells(unit)
		for a := 0; a < 9; a++ {
			i := cells[a]
			mask := cand[i]
			if b[i] != 0 || bitCount(mask) != 2 {
				continue
			}
			for j := a + 1; j < 9; j++ {
				k := cells[j]
				if b[k] != 0 || cand[k] != mask {
					continue
				}
				for _, other := range cells {
					if other != i && other != k && b[other] == 0 && cand[other]&mask != 0 {
						cand[other] &^= mask
						if cand[other] == 0 {
							return false
						}
						return true
					}
				}
			}
		}
	}
	return false
}

func eliminateBoxLines(b *Board, cand *[81]uint16) bool {
	// Pointing: if a box's candidates for a digit share one row/column, remove it outside that box.
	for box := 0; box < 9; box++ {
		cells := unitCells(18 + box)
		for d := uint8(1); d <= 9; d++ {
			positions := []int{}
			for _, i := range cells {
				if b[i] == 0 && cand[i]&(1<<d) != 0 {
					positions = append(positions, i)
				}
			}
			if len(positions) < 2 {
				continue
			}
			row, col := positions[0]/9, positions[0]%9
			sameRow, sameCol := true, true
			for _, i := range positions[1:] {
				if i/9 != row {
					sameRow = false
				}
				if i%9 != col {
					sameCol = false
				}
			}
			if sameRow {
				for c := 0; c < 9; c++ {
					i := row*9 + c
					if i/27 == box/3 && c/3 == box%3 {
						continue
					}
					if b[i] == 0 && cand[i]&(1<<d) != 0 {
						cand[i] &^= 1 << d
						return true
					}
				}
			}
			if sameCol {
				for r := 0; r < 9; r++ {
					i := r*9 + col
					if r/3 == box/3 && col/3 == box%3 {
						continue
					}
					if b[i] == 0 && cand[i]&(1<<d) != 0 {
						cand[i] &^= 1 << d
						return true
					}
				}
			}
		}
	}
	return false
}

func put(b *Board, cand *[81]uint16, i int, d uint8) {
	b[i] = d
	cand[i] = 0
	for _, unit := range []int{i / 9, 9 + i%9, 18 + (i/27)*3 + (i%9)/3} {
		for _, j := range unitCells(unit) {
			if b[j] == 0 {
				cand[j] &^= 1 << d
			}
		}
	}
}

func unitCells(unit int) []int {
	cells := make([]int, 9)
	switch {
	case unit < 9:
		for c := range cells {
			cells[c] = unit*9 + c
		}
	case unit < 18:
		col := unit - 9
		for r := range cells {
			cells[r] = r*9 + col
		}
	default:
		box := unit - 18
		for j := range cells {
			cells[j] = (box/3*3+j/3)*9 + box%3*3 + j%3
		}
	}
	return cells
}
func bitCount(mask uint16) int {
	n := 0
	for mask != 0 {
		mask &= mask - 1
		n++
	}
	return n
}
func firstDigit(mask uint16) uint8 {
	for d := uint8(1); d <= 9; d++ {
		if mask&(1<<d) != 0 {
			return d
		}
	}
	return 0
}
