package com.pimote.wear

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow

data class Row(val id: String, val revision: String, val workspace: String, val done: Boolean, val taskToken: String? = null)

interface QueueSource {
    val changes: Flow<*>
    suspend fun rotation(): List<Row>
    suspend fun open(row: Row): Item
    suspend fun submit(item: Item, action: Action)
    suspend fun read(item: Item, previous: Boolean): String
}

interface QueueController {
    val state: StateFlow<WatchState>
    fun revisit()
    fun act(key: Decision, action: Action)
}

fun startQueue(scope: CoroutineScope, source: QueueSource): QueueController = TODO()
