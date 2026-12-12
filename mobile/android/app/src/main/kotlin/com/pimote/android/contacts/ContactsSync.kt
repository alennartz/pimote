package com.pimote.android.contacts

import com.pimote.android.session.WorkspaceMeta
import com.pimote.android.telephony.PhoneAccountRules

/**
 * Pure-function contacts-sync logic. Computes the desired set of contact
 * entries from the current [SessionRepository] state and diffs them against
 * the existing entries to produce add/remove/update operations.
 *
 * The Android-specific layer (`ContactSyncRunner`) translates these
 * operations into `ContactsContract` `ContentProviderOperation` batches and
 * applies them to the system contacts database.
 */
object ContactsSync {

    /**
     * One contact entry as it should appear in the system contacts database.
     *
     * - [sourceId] is the stable cross-sync identifier stored in
     *   `RawContacts.SOURCE_ID`. Format: `"session:<id>"` or
     *   `"project:<base64url(workspacePath)>"`. Same scheme as the Pimote URI we
     *   emit on the contact's phone-number row, so the system dialer's
     *   number-to-contact lookup works either direction.
     * - [displayName] is the user-visible label.
     * - [pimoteUri] is the dial URI — `pimote:session:<id>` or
     *   `pimote:project:<base64url(workspacePath)>`. Stored as the contact's
     *   phone number; placing a call to that URI dispatches to the Pimote
     *   PhoneAccount via Telecom URI-scheme routing.
     * - [summary] is short text shown under the contact card's call action.
     */
    data class DesiredContact(
        val sourceId: String,
        val displayName: String,
        val pimoteUri: String,
        val summary: String,
    )

    /** A contact already present in ContactsContract under our Account. */
    data class ExistingContact(
        val sourceId: String,
        val rawContactId: Long,
        val displayName: String,
        val pimoteUri: String,
    )

    /** Diff result. Apply in order: deletions, then updates, then insertions. */
    data class SyncOps(
        val toInsert: List<DesiredContact>,
        val toDelete: List<Long>,                  // RawContacts._ID values
        val toUpdate: List<UpdatePair>,
    )

    /** Pair of (current rawContactId, new desired state) for label/URI changes. */
    data class UpdatePair(
        val rawContactId: Long,
        val desired: DesiredContact,
    )

    /**
     * Build the desired contact set from the repository state.
     *
     * **Only workspaces/workspaces become contacts.** Individual sessions are not
     * registered — a typical user has dozens-to-hundreds of sessions, most
     * of them transient or unnamed, and surfacing each as a separate
     * "contact" pollutes the system contact list with no-name entries.
     * Calling a workspace URI lets the user start (or resume) a session in
     * that workspace; that's the right granularity for a voice-driven affordance.
     *
     * Reuses [PhoneAccountRules.sanitize] and
     * [PhoneAccountRules.disambiguateWorkspaceLabels] for label rules. There is
     * no cap here: ContactsContract imposes no limit comparable to Telecom's
     * 10-account cap.
     */
    fun computeDesiredContacts(
        workspaces: List<WorkspaceMeta>,
    ): List<DesiredContact> {
        val out = ArrayList<DesiredContact>(workspaces.size)
        for (p in workspaces) {
            val raw = if (p.personaName != null) {
                p.personaName
            } else {
                val root = PhoneAccountRules.rootSegmentOf(p.workspacePath)
                if (root != null) "$root ${p.workspaceName}" else p.workspaceName
            }
            val prefix = PhoneAccountRules.sanitize(raw) ?: continue
            val sourceId = PhoneAccountRules.workspaceHandleId(p.workspacePath)
            out.add(
                DesiredContact(
                    sourceId = sourceId,
                    displayName = prefix,
                    pimoteUri = "pimote:$sourceId",
                    summary = "Call $prefix",
                ),
            )
        }
        return out
    }

    /**
     * Classify a raw_contacts row read back from ContactsContract into an
     * [ExistingContact]. A healthy synced contact always carries BOTH a
     * StructuredName ([displayName]) and a callable ([pimoteUri]) data row
     * — [computeDesiredContacts] never produces a contact missing either.
     *
     * If EITHER row is missing/blank the contact is an orphan: a full orphan
     * (both blank) from a failed insert, or a half-orphan (one blank) from an
     * external edit (the user deleted the name or callable row via the
     * Contacts app). An in-place update cannot repair a missing data row — the
     * update selection matches zero rows, silently no-ops, and the diff
     * re-emits the same UpdatePair on every reconcile forever, leaving the
     * contact permanently wrong/uncallable.
     *
     * So we surface any orphan under a synthetic `"orphan:<rawId>"` sourceId
     * the desired set can never match: [diff] routes it to `toDelete`, and the
     * canonical contact is reinserted because its real sourceId is no longer
     * present in the existing set — converging to a fresh, complete contact.
     */
    fun classifyExisting(
        sourceId: String,
        rawContactId: Long,
        displayName: String?,
        pimoteUri: String?,
    ): ExistingContact =
        if (!displayName.isNullOrBlank() && !pimoteUri.isNullOrBlank()) {
            ExistingContact(
                sourceId = sourceId,
                rawContactId = rawContactId,
                displayName = displayName,
                pimoteUri = pimoteUri,
            )
        } else {
            ExistingContact(
                sourceId = "orphan:$rawContactId",
                rawContactId = rawContactId,
                displayName = "",
                pimoteUri = "",
            )
        }

    /**
     * Diff the desired set against the existing set. Stable on [sourceId]:
     *
     * - sourceId in desired but not existing → insert
     * - sourceId in existing but not desired → delete
     * - sourceId in both, but displayName or pimoteUri differs → update
     * - sourceId in both with identical fields → no-op
     */
    fun diff(
        desired: List<DesiredContact>,
        existing: List<ExistingContact>,
    ): SyncOps {
        val desiredBySource = desired.associateBy { it.sourceId }
        val existingBySource = existing.associateBy { it.sourceId }

        val toInsert = desired.filter { it.sourceId !in existingBySource }
        val toDelete = existing.filter { it.sourceId !in desiredBySource }.map { it.rawContactId }
        val toUpdate = desired.mapNotNull { d ->
            val e = existingBySource[d.sourceId] ?: return@mapNotNull null
            if (e.displayName == d.displayName && e.pimoteUri == d.pimoteUri) null
            else UpdatePair(rawContactId = e.rawContactId, desired = d)
        }

        return SyncOps(toInsert = toInsert, toDelete = toDelete, toUpdate = toUpdate)
    }
}
