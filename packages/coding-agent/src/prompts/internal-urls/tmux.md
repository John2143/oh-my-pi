tmux://<session>/<window>.<pane> — a tmux pane's screen and scrollback as text (e.g. tmux://0/1.0).
Selectors as for files: tmux://0/1.0:-200 (or tmux://0/1.0-200) is the last 200 lines; with no selector you get the tail.
Every read needs exec approval. An omp pane's TUI clears its own scrollback when it repaints, so its history can be short.
