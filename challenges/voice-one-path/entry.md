---
name: voice-one-path
area: serve
needs: []
accept: Telegram, web and the voice verbs use the same configured voice and transcription; a grep finds one speech and one transcription client
surface: any
status: landed
evidence: V
provenance: agents-relay voice.py, agents-voice, agents-ears stt.py, klanker abi_packs.py
---

# voice-one-path

Speaking exists twice: the relay calls Groq itself for Telegram and the web, the voice verbs use agents-voice. Transcribing exists three times: relay (Groq or eureka), agents-ears, and local whisper in klanker. A voice chosen in one place is ignored in the other.

## Acceptance

agents-voice owns speaking, agents-ears owns listening and meetings. Relay and klanker only call them. Settings are read once, from the user.

## Notes

Keep Groq as a provider, move it. Without the packages the relay still has to say honestly that voice is off.

Landed: `src/klanker/speech.py` and the relay's `voice.py` only call the two packages; the setup choice is saved there (`save_choice`). Not tried with real speech yet.
