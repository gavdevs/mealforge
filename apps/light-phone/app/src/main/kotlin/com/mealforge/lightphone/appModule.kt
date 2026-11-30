package com.mealforge.lightphone

import kotlinx.coroutines.CoroutineScope

class AppModule(serverUrl: String, scope: CoroutineScope, cache: ReadCache? = null) : AutoCloseable {
    val client = MealforgeClient(serverUrl)
    val groceries = GroceryStore(client, scope, cache = cache)

    override fun close() {
        groceries.stop()
        client.close()
    }
}
