package com.pimote.android.car

import android.app.SearchManager
import android.content.Intent
import androidx.car.app.Screen
import androidx.car.app.ScreenManager
import androidx.car.app.Session
import androidx.lifecycle.lifecycleScope

class PimoteCarSession : Session() {
    private lateinit var home: CallPickerScreen

    override fun onCreateScreen(intent: Intent): Screen {
        home = CallPickerScreen(carContext, ProjectedCalls(carContext, lifecycleScope), initialQuery = intent.searchQuery())
        return home
    }

    override fun onNewIntent(intent: Intent) {
        carContext.getCarService(ScreenManager::class.java).popToRoot()
        home.showSearch(intent)
    }
}

internal fun Intent.searchQuery() = if (action == Intent.ACTION_SEARCH) getStringExtra(SearchManager.QUERY).orEmpty() else ""
