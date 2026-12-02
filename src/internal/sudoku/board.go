package sudoku

import "fmt"

type Board [81]uint8

type Difficulty string

const (
	Easy   Difficulty = "easy"
	Medium Difficulty = "medium"
	Hard   Difficulty = "hard"
	Expert Difficulty = "expert"
)

var Difficulties = []Difficulty{Easy, Medium, Hard, Expert}

func ParseDifficulty(s string) (Difficulty, error) {
	d := Difficulty(s)
	for _, candidate := range Difficulties {
		if d == candidate {
			return d, nil
		}
	}
	return "", fmt.Errorf("unknown difficulty %q", s)
}

func (b Board) Valid() bool {
	for i, n := range b {
		if n > 9 {
			return false
		}
		if n == 0 {
			continue
		}
		row, col := i/9, i%9
		for j := 0; j < 9; j++ {
			if j != col && b[row*9+j] == n {
				return false
			}
			if j != row && b[j*9+col] == n {
				return false
			}
		}
		br, bc := row/3*3, col/3*3
		for r := br; r < br+3; r++ {
			for c := bc; c < bc+3; c++ {
				if r*9+c != i && b[r*9+c] == n {
					return false
				}
			}
		}
	}
	return true
}

func (b Board) Complete() bool {
	for _, n := range b {
		if n == 0 {
			return false
		}
	}
	return b.Valid()
}

func (b Board) String() string {
	s := make([]byte, len(b))
	for i, n := range b {
		if n == 0 {
			s[i] = '.'
		} else {
			s[i] = '0' + n
		}
	}
	return string(s)
}

func ParseBoard(s string) (Board, error) {
	var b Board
	if len(s) != 81 {
		return b, fmt.Errorf("board must contain 81 cells")
	}
	for i, c := range []byte(s) {
		switch {
		case c == '.' || c == '0':
		case c >= '1' && c <= '9':
			b[i] = c - '0'
		default:
			return Board{}, fmt.Errorf("invalid cell %q", c)
		}
	}
	if !b.Valid() {
		return Board{}, fmt.Errorf("board violates Sudoku rules")
	}
	return b, nil
}
