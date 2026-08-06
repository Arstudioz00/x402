package httpbody

import (
	"errors"
	"io"
	"strings"
	"testing"
)

func TestReadAll(t *testing.T) {
	t.Run("short body", func(t *testing.T) {
		body, err := ReadAll(strings.NewReader("response"))
		if err != nil {
			t.Fatalf("ReadAll() error = %v", err)
		}
		if string(body) != "response" {
			t.Fatalf("ReadAll() body = %q, want response", body)
		}
	})

	t.Run("exact limit", func(t *testing.T) {
		body, err := ReadAll(io.LimitReader(zeroReader{}, MaxBytes))
		if err != nil {
			t.Fatalf("ReadAll() error = %v", err)
		}
		if int64(len(body)) != MaxBytes {
			t.Fatalf("ReadAll() length = %d, want %d", len(body), MaxBytes)
		}
	})

	t.Run("over limit", func(t *testing.T) {
		body, err := ReadAll(io.LimitReader(zeroReader{}, MaxBytes+1))
		if body != nil {
			t.Fatalf("ReadAll() body length = %d, want nil", len(body))
		}
		if !errors.Is(err, ErrResponseBodyTooLarge) {
			t.Fatalf("ReadAll() error = %v, want ErrResponseBodyTooLarge", err)
		}
	})

	t.Run("reader error", func(t *testing.T) {
		readErr := errors.New("read failed")
		body, err := ReadAll(errorReader{err: readErr})
		if body != nil {
			t.Fatalf("ReadAll() body length = %d, want nil", len(body))
		}
		if !errors.Is(err, readErr) {
			t.Fatalf("ReadAll() error = %v, want %v", err, readErr)
		}
	})
}

type zeroReader struct{}

func (zeroReader) Read(p []byte) (int, error) {
	for i := range p {
		p[i] = 0
	}
	return len(p), nil
}

type errorReader struct {
	err error
}

func (r errorReader) Read([]byte) (int, error) {
	return 0, r.err
}
