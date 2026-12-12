package com.pimote.android.shortcuts

import android.app.Activity
import android.os.Bundle
import android.provider.ContactsContract
import com.pimote.android.app.pimoteContainer
import com.pimote.android.contacts.PimoteContactsContract
import com.pimote.android.net.WsState
import com.pimote.android.util.L
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/** Contact-card ACTION_VIEW trampoline. Theme.NoDisplay must finish before onResume. */
class CallByDataRowActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        try {
            val row = intent?.data ?: return
            if (row.authority != ContactsContract.AUTHORITY) return
            val resolver = applicationContext.contentResolver
            val container = pimoteContainer
            container.applicationScope.launch {
                try {
                    val columns = arrayOf(ContactsContract.Data.DATA1, ContactsContract.Data.MIMETYPE)
                    val uri = resolver.query(row, columns, null, null, null)?.use { cursor ->
                        if (cursor.moveToFirst() && cursor.getString(1) == PimoteContactsContract.MIME_CALLABLE) {
                            cursor.getString(0)
                        } else null
                    } ?: return@launch

                    // Contacts can launch a cold process, before saved settings have started the socket.
                    val connected = withTimeoutOrNull(8_000) {
                        container.wsClient.state.first { it == WsState.Connected }
                    }
                    if (connected == null || !container.dialer.placeCall(uri)) {
                        L.w("Shortcuts", "Could not place contact call")
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    L.w("Shortcuts", "Could not read contact call action", e)
                }
            }
        } finally {
            finish()
        }
    }
}
