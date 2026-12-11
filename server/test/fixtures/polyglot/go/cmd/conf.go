package main

import "gopkg.in/yaml.v2"

func dump(v any) ([]byte, error) { return yaml.Marshal(v) }
