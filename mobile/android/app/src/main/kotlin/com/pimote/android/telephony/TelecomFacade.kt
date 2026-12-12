package com.pimote.android.telephony

internal fun interface TelecomFacade {
    /** Attaches controls when Telecom accepts the call, then suspends until it ends. */
    suspend fun addCall(dialUri: String, displayName: String, connection: PimoteConnection)
}
