# Angelia `language-guard` Plugin

Prompts Claude Code once to rewrite an English answer in Hebrew when the user's message was written in Hebrew (without invoking a second model). Works in both print mode and interactive tmux mode, and drops the first English answer so only the retry reaches the chat.

## Install and Enable

```bash
angelia plugin install ./examples/plugins/language-guard
angelia plugin enable language-guard --profile myprofile
angelia accept
angelia restart
```

Or configure per-profile options in `routing.yaml`:

```yaml
profiles:
  myprofile:
    cwd: ~/.angelia/workspace/profiles/myprofile
    plugins:
      language-guard:
        min_user_letters: 5
        min_answer_letters: 40
```
