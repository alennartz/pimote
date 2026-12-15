package com.pimote.wear.tile

import android.app.PendingIntent
import android.content.Intent
import android.graphics.drawable.Icon
import androidx.wear.watchface.complications.data.ComplicationData
import androidx.wear.watchface.complications.data.ComplicationType
import androidx.wear.watchface.complications.data.MonochromaticImage
import androidx.wear.watchface.complications.data.MonochromaticImageComplicationData
import androidx.wear.watchface.complications.data.PlainComplicationText
import androidx.wear.watchface.complications.data.ShortTextComplicationData
import androidx.wear.watchface.complications.datasource.ComplicationRequest
import androidx.wear.watchface.complications.datasource.SuspendingComplicationDataSourceService
import com.pimote.wear.MainActivity
import com.pimote.wear.R
import com.pimote.wear.WearApp

class QueueShortcutService : SuspendingComplicationDataSourceService() {
    override fun getPreviewData(type: ComplicationType) = shortcut(type, null, 3)

    override suspend fun onComplicationRequest(request: ComplicationRequest): ComplicationData? {
        val open = Intent(this, MainActivity::class.java)
        val tap = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE)
        val count = if (request.complicationType == ComplicationType.SHORT_TEXT) {
            val app = application as WearApp
            app.complication.count(request.immediateResponseRequired) { app.fetchSummary() }
        } else null
        return shortcut(request.complicationType, tap, count)
    }

    private fun shortcut(type: ComplicationType, tap: PendingIntent?, count: Int?): ComplicationData? {
        val description = getString(R.string.open_queue)
        return when (type) {
            ComplicationType.MONOCHROMATIC_IMAGE -> {
                val icon = Icon.createWithResource(this, R.drawable.ic_pimote)
                val image = MonochromaticImage.Builder(icon).setAmbientImage(icon).build()
                MonochromaticImageComplicationData.Builder(image, text(description)).setTapAction(tap).build()
            }
            ComplicationType.SHORT_TEXT -> {
                val label = count?.toString() ?: getString(R.string.app_name)
                val spoken = count?.let { resources.getQuantityString(R.plurals.open_queue_count, it, it) }
                ShortTextComplicationData.Builder(text(label), text(spoken ?: description))
                    .apply { if (count != null) setTitle(text(getString(R.string.app_name))) }
                    .setTapAction(tap)
                    .build()
            }
            else -> null
        }
    }

    private fun text(value: String) = PlainComplicationText.Builder(value).build()
}
