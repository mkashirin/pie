# Pi OpenAI Multi

Use multiple ChatGPT accounts in Pi and choose the account explicitly for each session. Ordinary
OpenAI models and sign-in remain separate.

## Add and select an account

[Install the bundle](../README.md#install). From the interactive Pi terminal:

```text
/openai-accounts add "Work Team"
/openai-accounts use "Work Team"
/model
```

Choose an `openai-multi` model in `/model`. Adding an account does not select it. The footer shows
the selected account on managed models.

| Action under `/openai-accounts` | Result                                                                  |
| ------------------------------- | ----------------------------------------------------------------------- |
| `list` / `status`               | Inspect local accounts and selection                                    |
| `use "Work Team"` / `clear`     | Select an account or clear the session selection                        |
| `rename` / `reauth`             | Change a label or sign in again without changing the account ID         |
| `remove`                        | Delete a managed account locally                                        |
| `move-existing`                 | Move the native login into the vault; removes it from Pi's native login |

Launch with `pi --openai-account "Work Team"` to override the saved selection for that launch.
Model availability depends on the account. See the [model catalog](docs/reference.md#model-catalog)
and [account reference](docs/reference.md) for command syntax, restoration, and moving a login.
