# Scoria

A live dashboard for llama.cpp-compatible servers (`llama-server` and forks such as Avalon), with GPU telemetry from `amd-smi`, `nvidia-smi` or the amdgpu sysfs.

![Requests](docs/requests.png)

One Python file, standard library only, plus a static page. Nothing to build or install.

## What it shows

- **Decode and prefill**: the live rate while a request runs, the last request's rate when idle, and the server's lifetime means. The charts use a log time axis: the last ten seconds take the right third, the rest of the five minutes folds into the left, and everything slides continuously as time passes.
- **VRAM**: a honeycomb of the card's memory, one cell per 1/96th. On Avalon it is split into weights, expert cache, KV cache, compute and other, from Avalon's `/metrics`, and cells flash on expert-cache misses. On other servers it shows used and free.
- **Requests**: one row per request with prompt and cached tokens, prefill and decode tok/s, output tokens, draft acceptance and duration. Rows come from `/slots` and are filled in with exact timings from the server log.
- **Slots**: the context window of each slot (cached, read, generated) and its current rate.
- **Hardware**: utilisation, power, temperature and VRAM with history; clocks, memory busy, hotspot and memory temperature, fan, PCIe, GTT; host CPU, load, RAM and swap; Avalon's expert-cache statistics.
- **GPU faults**: amdgpu page faults, `sq_intr` errors, ring timeouts and resets, and NVIDIA Xid events from the kernel log, counted since boot and listed under Logs.
- **Logs**: the server log, filterable to warnings or GPU faults.

![Hardware](docs/hardware.png)

## Run

```sh
python3 scoria.py --server http://127.0.0.1:8080 --log-file ~/llama-server.log
# then open http://127.0.0.1:8090
```

| Option | Default | |
|---|---|---|
| `--server URL` | `http://127.0.0.1:8080` | the llama-server to watch |
| `--model NAME` | | router mode: the model to watch (sent as `?model=`) |
| `--api-key KEY` | `$LLAMA_API_KEY` | if the server needs one |
| `--listen HOST:PORT` | `127.0.0.1:8090` | where the dashboard listens |
| `--log-file PATH` | | the server's `--log-file` output, JSONL (`--log-jsonl`) or text |
| `--journal-unit UNIT` | | read the log from a systemd unit's journal instead (`--user-unit` for a user unit) |
| `--gpu` | `auto` | `amd`, `nvidia`, `sysfs` or `none` |
| `--kernel` | `auto` | watch `journalctl -k` for GPU faults (needs the `adm` or `systemd-journal` group) |
| `--interval S` | `1` | poll interval |

The server needs `--metrics`; `/slots` is enabled by default. Without a log, rates come from `/slots` only and per-request timings are approximate.

A systemd user unit is in `contrib/scoria.service`.

### Remote access

Scoria has no authentication and shows the server log, so it binds to localhost by default. To reach it from other machines, put it behind something that does authenticate. For example, with Tailscale:

```sh
tailscale serve --bg --https 8443 http://127.0.0.1:8090
```

## API

`GET /api/state` returns everything the page draws, as JSON. `?full=0` trims the history series to their newest points, and `?log=N&kern=N` returns only log lines after those sequence numbers.

## Notes

- **Polling during prefill:** llama-server answers `/slots` and `/metrics` between batches. With a large `-ub`, live numbers update once per micro-batch during prefill.
- **History:** kept in memory for ten minutes and lost on restart.
- **AMD throttle status:** `amd-smi`'s throttle status is not shown, because RDNA3 cards report `THROTTLED` even when idle.

## Credits

The look is adapted from [Basalt](https://basalt.jgulfo.com)'s web UI (MIT). Fonts are Geist and Geist Mono (OFL). See [NOTICE](NOTICE).
