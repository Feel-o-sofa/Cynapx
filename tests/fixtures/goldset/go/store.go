package main

type Repo interface {
	Save() error
}

type FileRepo struct{}

func (f *FileRepo) Save() error {
	return nil
}

func Persist(r Repo) error {
	return r.Save()
}
