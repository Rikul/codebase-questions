package store

type Store struct{ items map[string]string }

func New() *Store { return &Store{items: map[string]string{}} }

func (s *Store) Get(k string) string { return s.items[k] }

func (s *Store) MustGet(k string) string {
	v := s.Get(k)
	if v == "" {
		panic(k)
	}
	return v
}
