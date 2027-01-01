# ADR 0030 — A group's name and its present invite link, for a plugin

Status: accepted 2027-01-01.

## Context

A plugin that shows the owner their chats (a phone app, a page) has only keys: `whatsapp:<number>@g.us` says nothing to a person, and
there is no way from it to the group. The adapters know a group's name, and WhatsApp gives a group's invite link to its admins. A
plugin has no adapter, and must not get one: it could send past the limits, or reset a link.

## Decision

1. **`runtime.chatInfo(key, { link? })` gives `{ name?, link? }`, and only reads.** `name` is the group's subject. `link`, when it is
   asked for, is the invite link the group has now. None is made and none is reset: the question to WhatsApp is its `get`. The
   feature is `chat-info`.
2. **Not known is not none.** `link: null`: there is none to be had here. The bot is no admin of the group, WhatsApp refused it, it is a
   private chat, or a platform with no such reading (Telegram; its groups have a name). An absent field: not known now (offline, no
   answer, too many questions). A private chat has no name: what there is would be a person's.
3. **Only for a chat that is in the table, where the plugin is on**, looked at before the question and again after it. Any other gets `{}`.
4. **WhatsApp's limits belong to the chats.** One chat at a time, 1.5 seconds between them. A link goes first, with the name of its chat, since somebody
   waits for them. (For a link the adapter may ask twice, one after the other: who is an admin, then the link.) Whoever waits is told 20 seconds after the question's own turn came that
   there is no answer (behind a question that hangs, that turn may come 80 seconds later), but the next question waits until that one ended, or a minute more. A chat that left the table while its question waited is not asked. A name is kept for an hour and a link for ten minutes, in memory only. What failed is not asked again for 5 minutes, and after
   WhatsApp's "too many" nothing is asked for 15. The group's own list says if the bot is an admin; where it says that it is none, the link is not asked for and is null, and where the bot does not find itself in the list, the link is not known.
5. **It never rejects, and no turn waits for it.**

## The link lets anyone in

Whoever has an invite link can join the group and read what is written there from then on, until an admin resets it. So no log line has
it (an error's text goes in without any address), no event and no API answer. `ANGELIA_WA_DEBUG`, which writes all of WhatsApp's traffic to
a file, would have it, as it has the messages. For a plugin the rule is the same: to the owner alone, and not into a file, a log or a chat.
The core cannot enforce that: a plugin is the owner's own code in the daemon.

## Consequences

- A name is free text that the group's members may be able to change. Control characters and line breaks are taken out, and nothing else: a
  plugin that shows it cuts it, and never takes it for proof of which chat or assistant it is.
- As long as it is not measured that the question makes no link (below), a plugin should ask for the link of one chat when its owner wants that one, and not for
  all of them to fill a list.
- A rename is seen within an hour. When a name cannot be read, the last one stays. A link that was reset meanwhile, or an admin right that was taken away, within ten minutes.
- With many chats the first reading of all names takes a while (20 chats: half a minute).

## Not proven yet

The tests use a stand-in for WhatsApp's socket. Not checked against WhatsApp itself: that `get` gives the same link each time and never makes
one where there was none; what exactly it answers to a member who is no admin; and where a group lets its members share the link, whether it would
give it to them (it is not asked then).
