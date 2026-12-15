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

class QueueShortcutService : SuspendingComplicationDataSourceService() {
    override fun getPreviewData(type: ComplicationType) = shortcut(type, null)

    override suspend fun onComplicationRequest(request: ComplicationRequest): ComplicationData? {
        val open = Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val tap = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE)
        return shortcut(request.complicationType, tap)
    }

    private fun shortcut(type: ComplicationType, tap: PendingIntent?): ComplicationData? {
        val description = PlainComplicationText.Builder(getString(R.string.open_queue)).build()
        val icon = Icon.createWithResource(this, R.drawable.ic_pimote)
        val image = MonochromaticImage.Builder(icon).setAmbientImage(icon).build()
        return when (type) {
            ComplicationType.MONOCHROMATIC_IMAGE ->
                MonochromaticImageComplicationData.Builder(image, description)
                    .setTapAction(tap)
                    .build()
            ComplicationType.SHORT_TEXT ->
                ShortTextComplicationData.Builder(
                    PlainComplicationText.Builder(getString(R.string.app_name)).build(),
                    description,
                )
                    .setMonochromaticImage(image)
                    .setTapAction(tap)
                    .build()
            else -> null
        }
    }
}
