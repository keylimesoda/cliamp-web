//go:build !unix && !windows

package fileutil

import "errors"

func LockFile(string) (func() error, error) {
	return nil, errors.New("file locking unsupported on wasm")
}
