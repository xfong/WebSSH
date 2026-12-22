# Known Issues

Findings from the Ubuntu 24.04 / 26.04 compatibility review (2026-12-04). Items marked **Mitigated** have a workaround or documentation in place; **Open** items still need a code change.

| # | Issue | Status |
|---|---|---|
| 1 | `setup.sh` requires root (`groupadd`, `/opt/webssh-pam-helper`, systemd unit, `sshd_config`) but has no `EUID` guard. | **Mitigated** — README now runs it with `sudo`; an explicit guard is still recommended. |
| 2 | `prereq.sh` only warns when `openssh-server` is absent. `setup.sh` appends `AcceptEnv DISPLAY` to `/etc/ssh/sshd_config` and reloads sshd, which aborts under `set -e` on a host without an SSH server. | **Open** — install `openssh-server` in `prereq.sh`, or keep the warning and document the dependency. |
| 3 | `docker-compose.yml` hardcoded the `172.18.0.0/16` subnet, so `docker compose up` failed on hosts where another network used it. | **Fixed** — Docker now chooses a free range; nothing depends on a fixed one since GUI sessions moved to private Unix sockets. |
| 4 | `authenticate-pam` 1.0.5 (2021) fails to compile on Node 26 (`v8::String::WriteUtf8` removed; Rush/node-authenticate-pam#39). | **Mitigated** — `prereq.sh` pins Node.js to 22.x and downgrades newer majors. |
| 5 | Ubuntu 26.04's archive `nodejs` 22.22.1 keeps `npm` in a separate package, so `npm` may be missing after `apt install nodejs`. | **Mitigated** — `prereq.sh` installs `npm` via apt when missing. |
| 6 | `webssh-pam-helper.service` had no ordering relative to `docker.service`. After a reboot Docker could create `/run/webssh/pam.sock` as a directory, which stopped the helper from starting, so every login failed. | **Fixed** — the container mounts the `/run/webssh` directory instead of the socket, systemd creates that directory at every start, and the helper removes a leftover directory. |
| 7 | ShellCheck 0.12.0 reports SC2336 (`cp -r`, line 409) and SC2129 (separate `echo >>` appends, line 470) in `setup.sh`. | **Open** — cosmetic; use `cp -R` and grouped redirects. |
