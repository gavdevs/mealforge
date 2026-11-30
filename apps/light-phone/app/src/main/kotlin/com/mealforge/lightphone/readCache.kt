package com.mealforge.lightphone

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import java.security.MessageDigest
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.first
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.nullable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull

/** A confirmed read restored from the persisted cache. */
data class CachedRead<T>(val value: T, val savedAt: Long)

/**
 * Bounded, server-scoped read cache over Android DataStore.
 *
 * The server origin and route are part of every entry, so changing the configured
 * server can never surface another server's data. Entries are JSON with a schema
 * marker; corrupt, oversized or incompatible values decode to null and are replaced
 * by the next successful read.
 */
class ReadCache(
    private val dataStore: DataStore<Preferences>,
    serverUrl: String,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private val server = serverUrl.trim().trimEnd('/')
    private val json = Json { ignoreUnknownKeys = true }

    suspend fun savePlan(plan: ActivePlan): Unit =
        save(planRoute(plan.planId), planSerializer, plan)

    suspend fun plan(planId: Int): CachedRead<ActivePlan>? =
        read(planRoute(planId), planSerializer)?.takeIf { it.value.planId == planId }

    suspend fun removePlan(planId: Int): Unit = remove(planRoute(planId))

    suspend fun saveActivePlan(plan: ActivePlan?): Unit =
        save(ACTIVE_PLAN_ROUTE, nullablePlanSerializer, plan)

    suspend fun activePlan(): CachedRead<ActivePlan?>? =
        read(ACTIVE_PLAN_ROUTE, nullablePlanSerializer)

    suspend fun savePlanList(kind: PlanListKind, plans: List<ActivePlan>): Unit =
        save(planListRoute(kind), planListSerializer, plans)

    suspend fun planList(kind: PlanListKind): CachedRead<List<ActivePlan>>? =
        read(planListRoute(kind), planListSerializer)

    suspend fun saveRecipe(recipe: RecipeDetail): Unit =
        save(recipeRoute(recipe.id), recipeSerializer, recipe)

    suspend fun recipe(id: Int): CachedRead<RecipeDetail>? =
        read(recipeRoute(id), recipeSerializer)?.takeIf { it.value.id == id }

    suspend fun removeRecipe(id: Int): Unit = remove(recipeRoute(id))

    suspend fun saveRecipeList(
        query: String?,
        favoritesOnly: Boolean,
        mealType: String?,
        items: List<RecipeSummary>,
    ): Unit = save(recipeListRoute(query, favoritesOnly, mealType), recipeListSerializer, items)

    suspend fun recipeList(
        query: String?,
        favoritesOnly: Boolean,
        mealType: String?,
    ): CachedRead<List<RecipeSummary>>? =
        read(recipeListRoute(query, favoritesOnly, mealType), recipeListSerializer)

    suspend fun saveGroceries(planId: Int, items: List<GroceryItem>): Unit {
        if (items.any { it.planId != planId }) return
        save(groceriesRoute(planId), groceriesSerializer, items)
    }

    suspend fun groceries(planId: Int): CachedRead<List<GroceryItem>>? =
        read(groceriesRoute(planId), groceriesSerializer)
            ?.takeIf { it.value.all { item -> item.planId == planId } }

    private suspend fun <T> save(route: String, serializer: KSerializer<T>, value: T) {
        try {
            val raw = json.encodeToString(
                CachedEnvelope.serializer(serializer),
                CachedEnvelope(SCHEMA_VERSION, server, route, now(), value),
            )
            if (raw.length > MAX_ENTRY_CHARS) {
                remove(route)
                return
            }
            val key = keyFor(route)
            dataStore.edit { preferences ->
                preferences[key] = raw
                evict(preferences, key)
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // A cache write is best effort; the network read already succeeded.
        }
    }

    private suspend fun <T> read(route: String, serializer: KSerializer<T>): CachedRead<T>? {
        return try {
            val raw = dataStore.data.first()[keyFor(route)] ?: return null
            if (raw.length > MAX_ENTRY_CHARS) return null
            val envelope = json.decodeFromString(CachedEnvelope.serializer(serializer), raw)
            if (envelope.schema != SCHEMA_VERSION ||
                envelope.server != server ||
                envelope.route != route
            ) return null
            CachedRead(envelope.value, envelope.savedAt)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        }
    }

    private suspend fun remove(route: String) {
        try {
            dataStore.edit { it.remove(keyFor(route)) }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // Ignore storage failures; the next successful read will replace the entry.
        }
    }

    private fun evict(preferences: MutablePreferences, keep: Preferences.Key<String>) {
        val entries = mutableListOf<StoredEntry>()
        preferences.asMap().forEach { (key, value) ->
            if (key.name.startsWith(KEY_PREFIX) && value is String) {
                @Suppress("UNCHECKED_CAST")
                val typed = key as Preferences.Key<String>
                entries += StoredEntry(typed, value, savedAtOf(value))
            }
        }
        var count = entries.size
        var chars = entries.sumOf { it.raw.length }
        val candidates = entries
            .filter { it.key != keep }
            .sortedWith(compareBy<StoredEntry> { it.savedAt }.thenBy { it.key.name })
            .toMutableList()
        while ((count > MAX_ENTRIES || chars > MAX_TOTAL_CHARS) && candidates.isNotEmpty()) {
            val victim = candidates.removeAt(0)
            preferences.remove(victim.key)
            count--
            chars -= victim.raw.length
        }
    }

    private fun savedAtOf(raw: String): Long =
        runCatching {
            json.parseToJsonElement(raw).jsonObject["savedAt"]?.jsonPrimitive?.longOrNull
        }.getOrNull() ?: Long.MIN_VALUE

    private fun keyFor(route: String): Preferences.Key<String> =
        stringPreferencesKey(KEY_PREFIX + hash("$server\n$route"))

    private fun hash(value: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
        val out = StringBuilder(32)
        for (index in 0 until 16) {
            val byte = digest[index].toInt() and 0xff
            out.append(HEX[byte ushr 4]).append(HEX[byte and 0x0f])
        }
        return out.toString()
    }

    private fun planRoute(planId: Int): String = "plan:$planId"

    private fun planListRoute(kind: PlanListKind): String = "planList:${kind.name}"

    private fun recipeRoute(recipeId: Int): String = "recipe:$recipeId"

    private fun recipeListRoute(query: String?, favoritesOnly: Boolean, mealType: String?): String =
        "recipeList:${encode(query)}:$favoritesOnly:${encode(mealType)}"

    private fun groceriesRoute(planId: Int): String = "groceries:$planId"

    private fun encode(value: String?): String = "${value?.length ?: -1}:${value.orEmpty()}"

    private data class StoredEntry(
        val key: Preferences.Key<String>,
        val raw: String,
        val savedAt: Long,
    )

    private companion object {
        const val SCHEMA_VERSION = 1
        const val KEY_PREFIX = "mealforge_read_cache:"
        const val ACTIVE_PLAN_ROUTE = "activePlan"
        const val MAX_ENTRIES = 64
        const val MAX_TOTAL_CHARS = 256_000
        const val MAX_ENTRY_CHARS = 128_000
        const val HEX = "0123456789abcdef"

        val planSerializer = ActivePlan.serializer()
        val nullablePlanSerializer = planSerializer.nullable
        val planListSerializer = ListSerializer(planSerializer)
        val recipeSerializer = RecipeDetail.serializer()
        val recipeListSerializer = ListSerializer(RecipeSummary.serializer())
        val groceriesSerializer = ListSerializer(GroceryItem.serializer())
    }
}

@Serializable
private data class CachedEnvelope<T>(
    val schema: Int,
    val server: String,
    val route: String,
    val savedAt: Long,
    val value: T,
)
