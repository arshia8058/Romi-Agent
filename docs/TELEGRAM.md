# Telegram Guide

Only the authorized admin ID from install time can use the bot; everyone else is
rejected and logged. Plain text messages become agent tasks. Prefix a specialist
role: `/coding`, `/devops`, `/debug`, `/security`, `/research`, `/monitor`.

| Command | What it does |
|---|---|
| `/start`, `/help` | Help |
| `/status` | Host CPU/RAM/disk, agent RSS, active provider/model, running tasks |
| `/providers` | List providers (id, status) + 🔎 retest buttons |
| `/addprovider` | Interactive add: type → endpoint → key → validation → model → probe |
| `/removeprovider` | Remove via buttons |
| `/models`, `/switchmodel` | Pick active provider/model via buttons |
| `/rolemodel <role> <providerId> <model>` | Per-role model (main/coding/…) |
| `/memory [add <text>\|del <id>]` | Long-term memory list/add/delete |
| `/tasks`, `/cancel <id>`, `/retry <id>` | Task history / cancel / re-run |
| `/projects [add <path>\|use <id>]` | Register Node projects (framework auto-detected), set active |
| `/servers` | This host info (multi-server registry not built yet — says so) |
| `/terminal <argv…>` | Run command as argv (no pipes/shell); sensitive = approval |
| `/settings [key value]` | View/change whitelisted settings (limits, monitor, …) |
| `/logs` | Tail agent log (secrets redacted) |
| `/plugins [enable\|disable <name>]` | Plugin list/toggle |
| `/backup` | Create backup and send DB copy |
| `/update [apply]` | Check/apply GitHub release update (checksum-verified, approval) |
| `/rollback <taskId>` | Restore files checkpointed during that task |
| `/browser [install\|test\|remove\|close]` | Optional Lightpanda browser: status/buttons, install (~78 MB), real test, remove, close session |

Send a document (≤20 MiB) and it is saved to the workspace inbox for analysis.
Sensitive actions show ✅/❌ approval buttons; they expire in 10 minutes and only
the admin who owns the task can decide.
