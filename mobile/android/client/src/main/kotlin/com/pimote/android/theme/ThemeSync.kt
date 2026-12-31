package com.pimote.android.theme

import com.pimote.android.net.WsClient
import com.pimote.android.net.WsConnectionLost
import com.pimote.android.net.WsRequestTimeout
import com.pimote.android.net.WsState
import com.pimote.android.protocol.GetUiThemeCommand
import com.pimote.android.protocol.ThemeCatalogChangedEvent
import com.pimote.android.protocol.UserConversationsChangedEvent
import java.util.UUID
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.filterIsInstance
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.flow.merge
import kotlinx.coroutines.flow.onStart
import kotlinx.serialization.json.JsonElement

fun WsClient.uiThemes() = merge(
    events.filterIsInstance<ThemeCatalogChangedEvent>().map { Unit },
    events.filterIsInstance<UserConversationsChangedEvent>().map { it.selectedThemeId }
        .onStart { emit(null) }.distinctUntilChanged().drop(1).map { Unit },
    state.filter { it == WsState.Connected }.map { Unit },
).conflate().mapNotNull {
    try {
        request(GetUiThemeCommand(UUID.randomUUID().toString()), JsonElement.serializer())
            .data?.let(::decodeTheme)
    } catch (_: WsConnectionLost) {
        null
    } catch (_: WsRequestTimeout) {
        null
    }
}.distinctUntilChanged()
