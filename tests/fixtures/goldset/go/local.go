package main

import "example.com/gold/client"

func ConfigureLocal() {
	cs := []*client.Client{}
	for _, c := range cs {
		c.Configure()
	}
}

func SaveMade() {
	rs := make([]Repo, 0)
	for _, r := range rs {
		r.Save()
	}
}

func ConfigureFirst(cs []*client.Client, m map[string]Repo) {
	cs[0].Configure()
	m["a"].Save()
}
