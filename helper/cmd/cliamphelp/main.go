package main

import (
	"context"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/keylimesoda/cliamp-web/helper/internal/relay"
)

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func main() {
	defaultListen := envOr("CLIAMPHELP_LISTEN", "0.0.0.0:8090")
	defaultToken := os.Getenv("CLIAMPHELP_TOKEN")
	defaultOrigins := envOr("CLIAMPHELP_ORIGINS",
		"https://keylimesoda.github.io,http://localhost:5173,http://127.0.0.1:5173")
	defaultMaxStreams, _ := strconv.Atoi(envOr("CLIAMPHELP_MAX_STREAMS", "16"))
	if defaultMaxStreams <= 0 {
		defaultMaxStreams = 16
	}

	listen := flag.String("listen", defaultListen, "address to listen on")
	token := flag.String("token", defaultToken, "shared secret token (required unless -allow-unauthenticated)")
	origins := flag.String("origins", defaultOrigins, "comma-separated CORS allowlist")
	maxStreams := flag.Int("max-streams", defaultMaxStreams, "maximum concurrent active streams")
	allowUnauth := flag.Bool("allow-unauthenticated", false, "allow running without a token (local dev only)")
	flag.Parse()

	if strings.TrimSpace(*token) == "" && !*allowUnauth {
		log.Fatal("CLIAMPHELP_TOKEN or -token is required (use -allow-unauthenticated only for local development)")
	}

	srv := relay.NewServer(relay.Config{
		Token:          strings.TrimSpace(*token),
		AllowedOrigins: strings.Split(*origins, ","),
		MaxStreams:     *maxStreams,
	})

	httpServer := &http.Server{
		Addr:              *listen,
		Handler:           srv,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
		// WriteTimeout is intentionally 0 so long-lived live radio streams are never cut off.
	}

	go func() {
		log.Printf("cliamphelp listening on %s (maxStreams=%d)", *listen, *maxStreams)
		if err := httpServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("server error: %v", err)
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	<-sigCh

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	log.Printf("shutting down cliamphelp...")
	_ = httpServer.Shutdown(ctx)
}
