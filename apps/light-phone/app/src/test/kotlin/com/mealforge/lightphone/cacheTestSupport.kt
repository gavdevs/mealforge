package com.mealforge.lightphone

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.emptyPreferences
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first

/**
 * In-memory [DataStore] used by the read-cache tests. DataStore is the
 * platform storage boundary, so tests exercise the real preference encoding
 * and corruption paths without touching a device file.
 */
internal class MemoryPreferencesDataStore(
    initial: Preferences = emptyPreferences(),
) : DataStore<Preferences> {
    private val state = MutableStateFlow(initial)

    override val data: Flow<Preferences> = state

    override suspend fun updateData(transform: suspend (t: Preferences) -> Preferences): Preferences {
        val updated = transform(state.value)
        state.value = updated
        return updated
    }
}

internal suspend fun DataStore<Preferences>.storedStrings(): List<String> =
    data.first().asMap().values.filterIsInstance<String>()

/**
 * Replaces every stored string with [transform]'s result. The cache owns its
 * preference keys, so tests corrupt whatever entries it wrote instead of
 * reaching for private key names.
 */
internal suspend fun DataStore<Preferences>.rewriteStoredStrings(transform: (String) -> String) {
    val current = data.first()
    updateData { preferences ->
        val mutable = preferences.toMutablePreferences()
        current.asMap().forEach { (key, value) ->
            if (value is String && key is Preferences.Key<*>) {
                @Suppress("UNCHECKED_CAST")
                mutable[key as Preferences.Key<String>] = transform(value)
            }
        }
        mutable.toPreferences()
    }
}

internal fun cachedPlan(
    planId: Int,
    displayName: String,
    status: String = "active",
    meals: List<PlanMeal> = listOf(),
) = ActivePlan(
    planId = planId,
    displayName = displayName,
    status = status,
    meals = meals,
    isFavorite = false,
    createdAt = "2026-01-01T00:00:00.000Z",
    name = displayName,
    completedAt = null,
)

internal fun cachedMeal(mealId: Int, planTitle: String = "Cached meal") = PlanMeal(
    mealId = mealId,
    mealType = "dinner",
    recipeId = 1,
    title = planTitle,
    cookedAt = null,
)

internal fun cachedRecipe(recipeId: Int, title: String) = RecipeDetail(
    id = recipeId,
    title = title,
    description = "Cached description",
    servings = 4,
    prepMinutes = 10,
    cookMinutes = 25,
    tags = listOf("cached"),
    mealTypes = listOf("dinner"),
    isFavorite = false,
    createdAt = "2026-01-01T00:00:00.000Z",
    stepsMarkdown = "1. Cached step",
    ingredients = listOf(
        RecipeIngredient(
            id = 1,
            name = "Salt",
            quantity = 1.0,
            unit = "tsp",
            section = "spices",
            sortOrder = 1,
        ),
    ),
    usedInPlans = listOf(RecipeUse(planId = 1, name = "Cached plan", displayName = "Cached plan")),
)

internal fun cachedRecipeSummary(recipeId: Int, title: String) = RecipeSummary(
    id = recipeId,
    title = title,
    description = "Cached description",
    servings = 4,
    prepMinutes = 10,
    cookMinutes = 25,
    tags = listOf("cached"),
    mealTypes = listOf("dinner"),
    isFavorite = false,
    createdAt = "2026-01-01T00:00:00.000Z",
)

internal fun cachedGroceryItem(itemId: Int, planId: Int, name: String) = GroceryItem(
    id = itemId,
    planId = planId,
    name = name,
    quantityText = "1 cup",
    section = "pantry",
    checked = false,
    isManual = false,
    sortOrder = 1,
)
