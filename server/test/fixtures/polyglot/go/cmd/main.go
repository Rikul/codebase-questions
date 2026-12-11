package main

import (
	"fmt"

	"example.com/poly/store"
)

func main() {
	s := store.New()
	fmt.Println(s.MustGet("a"))
}
