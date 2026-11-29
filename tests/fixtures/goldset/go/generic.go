package main

import "example.com/gold/client"

func PersistAny[R Repo](r R) error {
	return r.Save()
}

func ConfigureAll(cs []*client.Client) {
	for _, c := range cs {
		c.Configure()
	}
}

func ConfigureByName(m map[string]*client.Client) {
	for _, c := range m {
		c.Configure()
	}
}

type Group struct {
	Repos []Repo
}

func (r *Group) Save() error {
	for _, r := range r.Repos {
		r.Save()
	}
	return nil
}
