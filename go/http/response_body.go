package http

import "github.com/x402-foundation/x402/go/v2/internal/httpbody"

// ErrResponseBodyTooLarge indicates that an HTTP response exceeded the 4 MiB buffering limit.
var ErrResponseBodyTooLarge = httpbody.ErrResponseBodyTooLarge
