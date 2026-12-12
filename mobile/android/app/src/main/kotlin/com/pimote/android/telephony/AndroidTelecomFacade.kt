package com.pimote.android.telephony

import android.Manifest
import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.telecom.PhoneAccountHandle
import android.telecom.TelecomManager
import androidx.core.telecom.CallAttributesCompat
import androidx.core.telecom.CallsManager
import com.pimote.android.util.L

internal class AndroidTelecomFacade(private val context: Context) : TelecomFacade {
    private val manager by lazy {
        removeLegacyAccounts()
        CallsManager(context).apply { registerAppWithTelecom(CallsManager.CAPABILITY_BASELINE) }
    }

    override suspend fun addCall(dialUri: String, displayName: String, connection: PimoteConnection) {
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            throw SecurityException("Microphone permission required")
        }
        val attributes = CallAttributesCompat(
            displayName = displayName,
            address = Uri.parse(dialUri),
            direction = CallAttributesCompat.DIRECTION_OUTGOING,
            callType = CallAttributesCompat.CALL_TYPE_AUDIO_CALL,
            callCapabilities = CallAttributesCompat.SUPPORTS_SET_INACTIVE,
        )
        manager.addCall(
            callAttributes = attributes,
            onAnswer = { connection.setHeld(false) },
            onDisconnect = { connection.disconnectedByTelecom() },
            onSetActive = { connection.setHeld(false) },
            onSetInactive = { connection.setHeld(true) },
        ) { connection.attach(this) }
    }

    // Upgrades can retain ten old handles (the package limit). Never remove Core-Telecom's account.
    private fun removeLegacyAccounts() {
        val tm = context.getSystemService(TelecomManager::class.java) ?: return
        val legacy = ComponentName(context, "com.pimote.android.telephony.PimoteConnectionService")
        try {
            val old = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                tm.ownSelfManagedPhoneAccounts.filter { it.componentName == legacy }
            } else {
                listOf(PhoneAccountHandle(legacy, "pimote-service"))
            }
            for (handle in old) tm.unregisterPhoneAccount(handle)
        } catch (e: RuntimeException) {
            L.w("Tel", "Could not remove old calling accounts", e)
        }
    }
}
