package httpbody

import (
	"errors"
	"io"
)

// MaxBytes is the maximum HTTP response body size buffered by Go SDK clients.
const MaxBytes int64 = 4 << 20

// ErrResponseBodyTooLarge indicates that a response exceeded MaxBytes.
var ErrResponseBodyTooLarge = errors.New("http response body exceeds 4 MiB limit")

// ReadAll reads an HTTP response body without buffering more than MaxBytes+1.
func ReadAll(reader io.Reader) ([]byte, error) {
	body, err := io.ReadAll(io.LimitReader(reader, MaxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(body)) > MaxBytes {
		return nil, ErrResponseBodyTooLarge
	}
	return body, nil
}
