// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

package version

import (
	"context"
	"net/http"
	"sync"
	"time"

	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/types"
	"go.mau.fi/whatsmeow"
	wmstore "go.mau.fi/whatsmeow/store"
)

const DefaultPollInterval = 6 * time.Hour

type Fetcher func(ctx context.Context) (types.WAVersionTuple, error)
type Applier func(v types.WAVersionTuple)

type StatusStore interface {
	SaveWAVersionStatus(ctx context.Context, st types.WAVersionStatus) error
	LoadWAVersionStatus(ctx context.Context) (types.WAVersionStatus, error)
}

type Config struct {
	Store     StatusStore
	Interval  time.Duration
	AutoApply bool
	Fetcher   Fetcher
	Applier   Applier
}

type Poller struct {
	store     StatusStore
	interval  time.Duration
	autoApply bool
	fetcher   Fetcher
	applier   Applier

	mu      sync.RWMutex
	status  types.WAVersionStatus
	stopCh  chan struct{}
	doneCh  chan struct{}
	started bool
}

func DefaultFetcher(ctx context.Context) (types.WAVersionTuple, error) {
	httpClient := &http.Client{Timeout: 15 * time.Second}
	v, err := whatsmeow.GetLatestVersion(ctx, httpClient)
	if err != nil {
		return types.WAVersionTuple{}, err
	}
	return types.WAVersionTuple{v[0], v[1], v[2]}, nil
}

func DefaultApplier(v types.WAVersionTuple) {
	if v.IsZero() {
		return
	}
	wmstore.SetWAVersion(wmstore.WAVersionContainer{v[0], v[1], v[2]})
}

func BundledDefaultVersion() types.WAVersionTuple {
	v := wmstore.GetWAVersion()
	return types.WAVersionTuple{v[0], v[1], v[2]}
}

func NewPoller(ctx context.Context, cfg Config) *Poller {
	interval := cfg.Interval
	if interval <= 0 {
		interval = DefaultPollInterval
	}
	fetcher := cfg.Fetcher
	if fetcher == nil {
		fetcher = DefaultFetcher
	}
	applier := cfg.Applier
	if applier == nil {
		applier = DefaultApplier
	}

	bundled := BundledDefaultVersion()
	now := time.Now().UTC()
	st := types.WAVersionStatus{
		CurrentClientVersion: bundled,
		LatestWebVersion:     bundled,
		IsOutdated:           false,
		LastPolledAt:         types.FormatISO(now),
		NextPollAt:           types.FormatISO(now.Add(interval)),
		AutoApplied:          cfg.AutoApply,
		Source:               "bundled_default",
	}

	if cfg.Store != nil {
		if cached, err := cfg.Store.LoadWAVersionStatus(ctx); err == nil && !cached.CurrentClientVersion.IsZero() {
			st = cached
			if cfg.AutoApply && bundled.LessThan(st.LatestWebVersion) {
				applier(st.LatestWebVersion)
				st.CurrentClientVersion = st.LatestWebVersion
				st.IsOutdated = false
			} else if !st.CurrentClientVersion.IsZero() {
				applier(st.CurrentClientVersion)
			}
		}
	}

	return &Poller{
		store:     cfg.Store,
		interval:  interval,
		autoApply: cfg.AutoApply,
		fetcher:   fetcher,
		applier:   applier,
		status:    st,
	}
}

func (p *Poller) Status() types.WAVersionStatus {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.status
}

func (p *Poller) PollNow(ctx context.Context) (types.WAVersionStatus, error) {
	latest, err := p.fetcher(ctx)
	now := time.Now().UTC()

	p.mu.Lock()
	st := p.status
	st.LastPolledAt = types.FormatISO(now)
	st.NextPollAt = types.FormatISO(now.Add(p.interval))
	if err == nil && !latest.IsZero() {
		st.LatestWebVersion = latest
		st.Source = "wa_web_poll"
		if st.CurrentClientVersion.LessThan(latest) && p.autoApply {
			p.applier(latest)
			st.CurrentClientVersion = latest
			st.IsOutdated = false
		}
	}
	p.status = st
	p.mu.Unlock()

	if p.store != nil {
		_ = p.store.SaveWAVersionStatus(ctx, st)
	}
	return st, err
}

func (p *Poller) Start(ctx context.Context) {
	p.mu.Lock()
	if p.started {
		p.mu.Unlock()
		return
	}
	p.started = true
	p.stopCh = make(chan struct{})
	p.doneCh = make(chan struct{})
	stopCh := p.stopCh
	doneCh := p.doneCh
	interval := p.interval
	p.mu.Unlock()

	go func() {
		defer close(doneCh)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-stopCh:
				return
			case <-ticker.C:
				pollCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
				_, _ = p.PollNow(pollCtx)
				cancel()
			}
		}
	}()
}

func (p *Poller) Stop() {
	p.mu.Lock()
	if !p.started {
		p.mu.Unlock()
		return
	}
	p.started = false
	close(p.stopCh)
	doneCh := p.doneCh
	p.mu.Unlock()
	<-doneCh
}
