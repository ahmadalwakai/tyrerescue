# bOnline call assistance

The Assisted Chat app can prepare a booking draft from pasted call notes or a transcript for an admin to review. Automated bOnline transcript retrieval and live call transfer remain unavailable until account permissions and a working provider adapter are verified. No booking is saved by extracting text; the normal booking review and save flow remains required.

## Capability contract

`GET /api/mobile/admin/phone/capabilities` requires mobile admin authentication and returns a private, non-cacheable response:

```json
{
  "provider": "bonline",
  "incomingCallerId": true,
  "transfer": { "available": false, "reason": "Call transfer is not enabled for this account yet." },
  "transcript": { "available": false, "reason": "Automatic call transcripts are not enabled for this account yet. Paste call notes or a transcript to prepare a draft." },
  "manualTranscriptDraft": true
}
```

`incomingCallerId` means the webhook feed is configured and this admin is permitted to read it. It does not verify provider delivery, storage health, an active call, call-control permissions, or recording access. Missing configuration or exclusion from `BONLINE_ADMIN_USER_IDS` returns `incomingCallerId: false`. Existing webhook configuration must not enable either advanced capability. Unsupported backends and failed capability requests must leave provider controls unavailable.

## Evidence and prerequisites

Checked on 28 October 2026: [bOnline's published plans](https://www.bonline.com/pricing/) offer recording, transcription, summaries and searchable call history. This product description does not establish API access for this account. The current repository integration handles `call_created` and `call_ended` webhooks; it contains no verified bOnline call-control or transcript API adapter.

[Wazo's call-control reference](https://wazo-platform.org/documentation/api/application.html) documents `POST /users/me/transfers` with the `calld.users.me.transfers.create` ACL and `exten`, `initiator_call`, optional `flow`, and optional `timeout` fields. Its general transfer API requires more call-leg context. These upstream APIs are evidence of platform functionality, not confirmation of the bOnline account's endpoints, permissions, or supported version. Do not call a guessed bOnline equivalent.

Before enabling call transfer, obtain the provider-approved API base URL, authentication method, account ACLs and supported transfer contract. Map booking owners to verified provider users/extensions on the server. Resolve and authorize the live operator call and correct customer leg against the current account immediately before transfer; an old incoming-call event or matching phone number is insufficient. Handle ended calls, unavailable recipients, timeouts and ambiguous responses without automatically repeating a potentially completed transfer. An attended transfer must support completion/cancellation and preserve the original caller until confirmed.

Before enabling automatic transcripts, confirm this account's recording entitlement and the actual transcript endpoint or authenticated webhook, payload schema, call identifiers, availability delay, pagination and retention. Apply account/admin checks and validate provenance before offering text to the booking review screen. Do not accept arbitrary recording URLs or treat product marketing as an API contract.

## Manual workflow limits

Pasted notes are supplied by the operator. They are not proof of provider transcription or a live call. Review the extracted location, tyre size and problem against the original text, correct omissions or ambiguity, and confirm the service location using the usual booking flow. Extraction must not invent coordinates, resolve conflicting details silently, overwrite an existing booking, or bypass the normal save validation. The transfer control must stay unavailable until a real, tested integration exists.

In the **Customer** step, use **Call assistance** → paste text → **Review extracted details**. Edit or deselect the proposed location, tyre size and problem, choose the service, then select **Apply to draft**. Continue through the ordinary address, tyre, price and booking review steps. Drafts already linked to a quote or booking must be cleared or replaced before applying call details.

Extraction uses local rules for English and Arabic notes, including standard tyre notation; it is not speech recognition or a general language model. Unrecognized wording needs manual entry. Conflicting locations and uncertain or conflicting sizes are left unselected. Selecting an inspection does not promise tyre repair. For inspection and locking-nut services, a selected reported size is also retained in the notes because those services do not save tyre lines.

Raw pasted text stays in the editor's memory until clear, successful apply, or unmount. Only approved fields enter the existing persisted draft. Applying a different address clears its coordinates for selection from suggestions; changing a tyre size clears its old fitment/price metadata and sidewall confirmation. This step does not call booking creation, payment, or dispatch endpoints.
