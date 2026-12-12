//go:build js || wasip1

package lyrics

import "io/fs"

func readLRCFile(string) ([]byte, error) {
	return nil, fs.ErrNotExist
}
