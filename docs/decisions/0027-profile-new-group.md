# ADR 0027 — A new profile with its own WhatsApp group, from a chat

Status: accepted 2026-12-25.

## Context

A new profile needed steps by hand: make a WhatsApp group, add the bot, write there, or run
`angelia profile add` in a terminal and restart. The owner wants to say "open a new profile for X" to an
agent, say yes once, and then answer in the new group what the profile is for.

## Decision

1. **The daemon does it, the agent asks.** `angelia profile new` opens a request (`POST /profile/new`). It
   waits in the same book as a notify request (ADR 0024): one waiting request in a chat, the same person
   rule, preview, answers and expiry. A second copy of those rules would drift. Only the owner's own
   yes creates anything.
2. **Off by default, per profile** (`new_profiles.enabled`), never for a customer or an isolated profile. The
   request has no field for rights: the new profile is what the `onboard:` block says.
3. **Only an owner in `onboard.owners`**, the people who may already start a profile by writing in a new chat.
4. **A daily limit for the instance** (default 3). It counts the tries, since a try is what WhatsApp sees.
5. **A ledger row before each step** (`profile-new.jsonl`): `yes`, `create`, `group`, `made`, then `done` or
   `end`. The `create` row must be on disk before WhatsApp is asked. The next start reads the last row:
   it finishes a known group, looks for one that may exist, or says that nothing began. It has no path
   that creates a group.
6. **No blind retry.** Baileys (7.0.0-rc14, the bundled build) answers a timed-out query with an empty
   result, so `groupCreate` then throws a metadata error with no server code. Only a 4xx code from the
   server is taken as "no group". After anything else the daemon lists the account's groups and takes the
   one with this name, made since the request, when WhatsApp names this account as its creator. Where the
   creator is left out, this account must be the group's creator in its list of people, with at most one
   other person. With none found, the chat is told that it is not known, and the ledger keeps that: the next
   request for the name looks again before it asks for a group. A late answer is told, and its group is kept
   for that request. It is not taken without a new yes: the owner was told that there is no profile.
7. **The people in the group are read back.** `groupCreate` returns the people asked for and drops
   WhatsApp's per-person error, so its answer does not say whether the owner was added. A group with only
   the bot in it means no: the owner gets an invite link in a direct message.
8. **Unknown groups wait while one is being made.** The new group's id comes with the create's answer, but
   its events can come first. A message or a join of a WhatsApp group with no route waits until the group is
   routed and its first turn has its place in the queue. That place is taken before the route goes live, so
   no message can run before the first turn; who is in the group is read inside it.
9. **The first message is the agent's.** Its first turn runs with the onboarding prompt and the purpose. A
   fixed line and then the agent's own would be two messages, and a fixed question cannot use the purpose. When
   the owner is not in the group yet, the turn waits for the first message there: a person who joins
   does not see earlier ones.
10. **No mention needed** in such a group unless `onboard.mention` is set: it holds one person and the bot.

## Consequences

- A failed onboarding now removes the folder it had just made, for every way a profile is made, so the
  name is free for the next try.
- For up to about three and a half minutes for each creation (a look for an earlier group 45 s, the create
  90 s, a look after no answer 45 s, and the profile's files, with grok's trust step 30 s), messages in other unknown WhatsApp groups can be late. With
  `hold_unmatched_minutes` on they are on disk meanwhile, also those that do not address the bot. These are
  marked in the file; after a stop, the next start deletes them and keeps the ones that address the bot. So an
  owner's unaddressed message in a new group is lost if Angelia stops before the group has its route.
- The person to add comes from the yes itself (`Inbound.senderJid`), as a full WhatsApp id. A bare id can be
  a phone or a lid, and a wrong guess would add a stranger; with no full id nothing is created.
- Telegram is refused: a bot cannot create a group there. `angelia profile connect` is the way.

## Not proven yet

Tests run the real adapter on a fake socket. Not checked with WhatsApp itself: a real create, what it does
when the owner's privacy settings refuse the add, and whether an owner known only by a lid can be added.
