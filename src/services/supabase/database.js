/**
 * Supabase Database Service
 * Handles recipes, folders, and data synchronization
 */

import { supabase } from './config';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as FileSystem from 'expo-file-system/legacy';
import { getHighConfidenceTags } from '../../utils/autoTag';

import { log } from '../../utils/log';
import { dbg } from '../../utils/debugLog';
import { getWebViewImageFetcher } from '../../utils/webviewImageFetcher';
import { buildInternalRecipeUrl, isInternalUrl } from '../../constants/app';
import { APP_NAME } from '../../constants/app';
import { RecipeExtractor } from '../../../RecipeExtractor';
import { isInstagramUrl, fetchInstagramPost } from '../../utils/instagramImport';
const LAST_SYNC_KEY = '@last_sync_timestamp';

/**
 * Save recipes to Supabase for a user
 * @param {string} userId - User's unique ID
 * @param {Array} recipes - Array of recipe objects
 */
export const saveRecipesToDatabase = async (userId, recipes) => {
  try {
    const recipesToUpsert = recipes.map(recipe => {
      // Handle createdAt - could be number, string, or Date
      let createdAtISO;
      if (recipe.createdAt) {
        if (typeof recipe.createdAt === 'number') {
          createdAtISO = new Date(recipe.createdAt).toISOString();
        } else if (typeof recipe.createdAt === 'string') {
          createdAtISO = new Date(recipe.createdAt).toISOString();
        } else {
          createdAtISO = new Date().toISOString();
        }
      } else {
        createdAtISO = new Date().toISOString();
      }

      return {
        id: recipe.id,
        user_id: userId,
        title: recipe.title || 'Untitled Recipe',
        ingredients: recipe.ingredients || '',
        instructions: recipe.instructions || '',
        folder: recipe.folder || 'All Recipes',
        source_url: recipe.url || recipe.sourceUrl || recipe.source_url || null,
        image_url: recipe.imageUrl || recipe.image_url || recipe.image || null,
        notes: recipe.notes || null,
        tags: recipe.tags || [],
        is_private: recipe.isPrivate || false,
        deleted_at: recipe.deletedAt ? new Date(recipe.deletedAt).toISOString() : null,
        created_at: createdAtISO,
        updated_at: new Date().toISOString(),
        // New fields for stats and versioning
        stats: recipe.stats || { likes: 0, saves: 0, views: 0 },
        original_recipe: recipe.originalRecipe || null,
        has_edits: recipe.hasEdits || false,
        edit_history: recipe.editHistory || [],
        viewing_original: recipe.viewingOriginal || false,
        edited_version: recipe.editedVersion || null,
      };
    });

    // Filter out any recipes that somehow still don't have an ID
    const validRecipes = recipesToUpsert.filter(r => r.id);

    if (validRecipes.length === 0) {
      log('⚠️ No valid recipes to save (all missing IDs)');
      return;
    }

    const { error } = await supabase
      .from('recipes')
      .upsert(validRecipes, { onConflict: 'id' });

    if (error) {
      console.error('Supabase upsert error:', error);
      throw error;
    }

    log(`✅ Saved ${validRecipes.length} recipes to Supabase`);
  } catch (error) {
    console.error('❌ Error saving recipes:', error);
    throw error;
  }
};

/**
 * Load recipes from Supabase for a user (V2 - reads from new tables)
 * @param {string} userId - User's unique ID
 * @returns {Promise<Array>} Array of recipes
 */
export const loadRecipesFromDatabase = async (userId) => {
  try {
    // Query user_recipes_v2 joined with global_recipes
    const { data, error } = await supabase
      .from('user_recipes_v2')
      .select(`
        id,
        user_id,
        global_recipe_id,
        local_recipe_data,
        local_edits,
        folder,
        folders,
        tags,
        is_favorite,
        notes,
        imported_from,
        imported_at,
        deleted_at,
        created_at,
        updated_at,
        global_recipes (
          id,
          source_url,
          title,
          ingredients,
          instructions,
          image_url,
          prep_time,
          cook_time,
          total_time,
          servings,
          nutrition,
          author,
          tags
        )
      `)
      .eq('user_id', userId)
      .is('deleted_at', null);

    if (error) throw error;

    const recipes = data.map(row => {
      // Get base recipe data from global_recipes or local_recipe_data
      const globalRecipe = row.global_recipes;
      const localData = row.local_recipe_data;

      // Base recipe comes from global or local
      const baseTitle = globalRecipe?.title || localData?.title || 'Untitled';
      const baseIngredients = globalRecipe?.ingredients || localData?.ingredients;
      const baseInstructions = globalRecipe?.instructions || localData?.instructions;
      const baseImageUrl = globalRecipe?.image_url || localData?.image_url;
      const sourceUrl = globalRecipe?.source_url || null;

      // Parse ingredients
      let ingredients = baseIngredients;
      if (typeof ingredients === 'string') {
        try {
          const parsed = JSON.parse(ingredients);
          if (typeof parsed === 'object' && !Array.isArray(parsed)) {
            ingredients = parsed;
          } else if (Array.isArray(parsed)) {
            ingredients = { main: parsed };
          } else {
            ingredients = { main: ingredients.split('\n').filter(l => l.trim()) };
          }
        } catch {
          ingredients = { main: ingredients.split('\n').filter(l => l.trim()) };
        }
      } else if (Array.isArray(ingredients)) {
        ingredients = { main: ingredients };
      } else if (!ingredients || typeof ingredients !== 'object') {
        ingredients = { main: [] };
      }

      // Parse instructions
      let instructions = baseInstructions;
      if (typeof instructions === 'string') {
        try {
          const parsed = JSON.parse(instructions);
          if (Array.isArray(parsed)) {
            instructions = parsed;
          } else {
            instructions = instructions.split('\n').filter(l => l.trim());
          }
        } catch {
          instructions = instructions.split('\n').filter(l => l.trim());
        }
      } else if (!Array.isArray(instructions)) {
        instructions = [];
      }

      // Extract variants from local_edits
      const localEdits = row.local_edits || {};
      const variants = localEdits.variants || [];
      const selectedVariantId = localEdits.selectedVariantId || null;
      const hasEdits = variants.length > 0;

      // Build originalRecipe for compatibility (base version)
      const originalRecipe = hasEdits ? {
        title: baseTitle,
        ingredients: ingredients,
        instructions: instructions,
      } : null;

      // Handle folders array - use folders if available, fallback to single folder
      const folders = row.folders && row.folders.length > 0
        ? row.folders
        : [row.folder || 'All Recipes'];
      // Primary folder for backward compatibility (first custom folder, or first folder)
      const primaryFolder = folders.find(f => f !== 'All Recipes') || folders[0] || 'All Recipes';

      return {
        id: row.id,
        title: baseTitle,
        ingredients: ingredients,
        instructions: instructions,
        folder: primaryFolder,  // For backward compatibility
        folders: folders,       // New: array of all folders
        url: sourceUrl,
        source_url: sourceUrl,
        // A photo the user attached wins over the global layer's image.
        // It rides in local_edits (like customNutrition) because
        // global-linked rows - scans included - have no
        // local_recipe_data to keep it in
        image_url: localEdits.customImage || baseImageUrl,
        customImage: localEdits.customImage || null,
        notes: row.notes,
        prep_time: globalRecipe?.prep_time || localData?.prep_time || null,
        cook_time: globalRecipe?.cook_time || localData?.cook_time || null,
        total_time: globalRecipe?.total_time || localData?.total_time || null,
        servings: globalRecipe?.servings || localData?.servings || null,
        // User-entered nutrition (scans/custom recipes) wins over the
        // global layer - it lives in local_edits because global-linked
        // rows have no local_recipe_data
        nutrition: localEdits.customNutrition || globalRecipe?.nutrition || localData?.nutrition || null,
        customNutrition: localEdits.customNutrition || null,
        tags: row.tags || [],                       // user's own tags (editable)
        globalTags: globalRecipe?.tags || [],       // shared auto-tags (read-only)
        source: localData?.source || null,          // 'manual' | 'scan' | null
        // Source-side author: a website's recipe author, or the
        // Instagram handle a caption import came from
        author: globalRecipe?.author || localData?.author || null,
        createdBy: localData?.createdBy || null,
        isFavorite: row.is_favorite || false,
        createdAt: new Date(row.created_at).getTime(),
        updatedAt: new Date(row.updated_at).getTime(),
        importedFrom: row.imported_from,
        importedAt: row.imported_at ? new Date(row.imported_at).getTime() : null,
        // Versioning
        originalRecipe: originalRecipe,
        hasEdits: hasEdits,
        viewingOriginal: selectedVariantId === null,
        variants: variants,
        selectedVariantId: selectedVariantId,
        // Global reference
        globalRecipeId: row.global_recipe_id,
      };
    });

    // Deduplicate by global_recipe_id (merge folders for same recipe)
    // This handles cases where the same recipe exists multiple times with different folders
    const deduped = [];
    const seenGlobalIds = new Map(); // global_recipe_id -> index in deduped
    const seenIds = new Set(); // for recipes without global_recipe_id

    for (const recipe of recipes) {
      if (recipe.globalRecipeId) {
        // Recipe has a global reference - dedupe by globalRecipeId
        const existingIndex = seenGlobalIds.get(recipe.globalRecipeId);
        if (existingIndex !== undefined) {
          // Merge folders from duplicate entry
          const existing = deduped[existingIndex];
          const existingFolders = existing.folders || [existing.folder || 'All Recipes'];
          const newFolders = recipe.folders || [recipe.folder || 'All Recipes'];
          const mergedFolders = [...new Set([...existingFolders, ...newFolders])];
          existing.folders = mergedFolders;
          existing.folder = mergedFolders.find(f => f !== 'All Recipes') || mergedFolders[0];
          log(`🔄 Merged duplicate recipe "${recipe.title}" - folders: ${mergedFolders.join(', ')}`);
        } else {
          seenGlobalIds.set(recipe.globalRecipeId, deduped.length);
          deduped.push(recipe);
        }
      } else {
        // No global reference - dedupe by ID
        if (!seenIds.has(recipe.id)) {
          seenIds.add(recipe.id);
          deduped.push(recipe);
        }
      }
    }

    if (deduped.length !== recipes.length) {
      log(`⚠️ [V2] Merged ${recipes.length - deduped.length} duplicate entries`);
    }

    log(`📚 [V2] Loaded ${deduped.length} recipes from new tables`);
    return deduped;
  } catch (error) {
    console.error('❌ [V2] Error loading recipes:', error);
    // Fallback to old table if V2 fails
    log('⚠️ Falling back to old recipes table...');
    return await loadRecipesFromDatabaseLegacy(userId);
  }
};

/**
 * Load recipes from old table (legacy fallback)
 * @param {string} userId - User's unique ID
 * @returns {Promise<Array>} Array of recipes
 */
export const loadRecipesFromDatabaseLegacy = async (userId) => {
  try {
    const { data, error } = await supabase
      .from('recipes')
      .select('*')
      .eq('user_id', userId)
      .is('deleted_at', null);

    if (error) throw error;

    const recipes = data.map(row => {
      let ingredients = row.ingredients;
      if (typeof ingredients === 'string') {
        try {
          const parsed = JSON.parse(ingredients);
          if (typeof parsed === 'object' && !Array.isArray(parsed)) {
            ingredients = parsed;
          } else if (Array.isArray(parsed)) {
            ingredients = { main: parsed };
          } else {
            ingredients = { main: ingredients.split('\n').filter(l => l.trim()) };
          }
        } catch {
          ingredients = { main: ingredients.split('\n').filter(l => l.trim()) };
        }
      } else if (Array.isArray(ingredients)) {
        ingredients = { main: ingredients };
      } else if (!ingredients || typeof ingredients !== 'object') {
        ingredients = { main: [] };
      }

      let instructions = row.instructions;
      if (typeof instructions === 'string') {
        try {
          const parsed = JSON.parse(instructions);
          if (Array.isArray(parsed)) {
            instructions = parsed;
          } else {
            instructions = instructions.split('\n').filter(l => l.trim());
          }
        } catch {
          instructions = instructions.split('\n').filter(l => l.trim());
        }
      } else if (!Array.isArray(instructions)) {
        instructions = [];
      }

      return {
        id: row.id,
        title: row.title,
        ingredients: ingredients,
        instructions: instructions,
        folder: row.folder,
        url: row.source_url,
        source_url: row.source_url,
        image_url: row.image_url,
        notes: row.notes,
        nutrition: row.nutrition || null,
        prep_time: row.prep_time || null,
        cook_time: row.cook_time || null,
        total_time: row.total_time || null,
        servings: row.servings || null,
        tags: row.tags || [],
        isPrivate: row.is_private || false,
        createdAt: new Date(row.created_at).getTime(),
        updatedAt: new Date(row.updated_at).getTime(),
        stats: row.stats || { likes: 0, saves: 0, views: 0 },
        originalRecipe: row.original_recipe || null,
        hasEdits: row.has_edits || (row.variants?.length > 0) || false,
        editHistory: row.edit_history || [],
        viewingOriginal: row.viewing_original || false,
        editedVersion: row.edited_version || null,
        variants: row.variants || [],
        selectedVariantId: row.selected_variant_id || null,
      };
    });

    log(`📚 [Legacy] Loaded ${recipes.length} recipes from old table`);
    return recipes;
  } catch (error) {
    console.error('❌ [Legacy] Error loading recipes:', error);
    throw error;
  }
};

/**
 * Save a single recipe
 * @param {string} userId - User's unique ID
 * @param {Object} recipe - Recipe object
 */
export const saveRecipeToDatabase = async (userId, recipe) => {
  try {
    const imageUrl = recipe.imageUrl || recipe.image_url || recipe.image;

    // Serialize ingredients as JSON string to preserve structure
    let ingredients;
    if (typeof recipe.ingredients === 'object' && recipe.ingredients !== null) {
      ingredients = JSON.stringify(recipe.ingredients);
    } else if (Array.isArray(recipe.ingredients)) {
      ingredients = JSON.stringify({ main: recipe.ingredients });
    } else {
      ingredients = recipe.ingredients || '';
    }

    // Serialize instructions as JSON string to preserve array
    let instructions;
    if (Array.isArray(recipe.instructions)) {
      instructions = JSON.stringify(recipe.instructions);
    } else {
      instructions = recipe.instructions || '';
    }

    // Build recipe_data object with all local data including folders
    const recipeData = {
      id: recipe.id,
      title: recipe.title,
      folders: recipe.folders || (recipe.folder ? [recipe.folder] : ['All Recipes']),
      folder: recipe.folder || recipe.folders?.[0] || 'All Recipes',
      image_url: imageUrl,
      ingredients: recipe.ingredients,
      instructions: recipe.instructions,
      notes: recipe.notes,
      createdBy: recipe.createdBy,
      createdAt: recipe.createdAt,
      updatedAt: recipe.updatedAt,
    };

    log('📸 Saving recipe:', recipe.title, 'image_url:', imageUrl, 'folders:', recipeData.folders);

    const { error } = await supabase
      .from('recipes')
      .upsert({
        id: recipe.id,
        user_id: userId,
        title: recipe.title || 'Untitled Recipe',
        ingredients: ingredients,
        instructions: instructions,
        folder: recipe.folder || recipe.folders?.[0] || 'All Recipes',
        source_url: recipe.url || recipe.sourceUrl || recipe.source_url || null,
        image_url: imageUrl || null,
        notes: recipe.notes || null,
        tags: recipe.tags || [],
        is_private: recipe.isPrivate || false,
        created_at: recipe.createdAt ? new Date(recipe.createdAt).toISOString() : new Date().toISOString(),
        updated_at: new Date().toISOString(),
        // Store full recipe data for proper folder support
        recipe_data: recipeData,
        // New fields for stats and versioning
        stats: recipe.stats || { likes: 0, saves: 0, views: 0 },
        original_recipe: recipe.originalRecipe || null,
        has_edits: recipe.hasEdits || (recipe.variants?.length > 0) || false,
        edit_history: recipe.editHistory || [],
        viewing_original: recipe.viewingOriginal || false,
        edited_version: recipe.editedVersion || null,
        // Variants support
        variants: recipe.variants || [],
        selected_variant_id: recipe.selectedVariantId || null,
      }, { onConflict: 'id' });

    if (error) throw error;

    log(`✅ Saved recipe "${recipe.title}" with folders:`, recipeData.folders);
  } catch (error) {
    console.error('❌ Error saving recipe:', error);
    throw error;
  }
};

/**
 * Delete a recipe (soft delete)
 * @param {string} userId - User's unique ID
 * @param {string} recipeId - Recipe ID
 */
export const deleteRecipeFromDatabase = async (userId, recipeId) => {
  const deletedAt = new Date().toISOString();
  let anySuccess = false;

  // Delete from OLD recipes table
  try {
    const { error } = await supabase
      .from('recipes')
      .update({ deleted_at: deletedAt })
      .eq('id', recipeId)
      .eq('user_id', userId);

    if (error) {
      console.error('❌ Delete from recipes failed:', error);
    } else {
      log(`✅ Marked deleted in recipes table: ${recipeId}`);
      anySuccess = true;
    }
  } catch (err) {
    console.error('❌ recipes delete error:', err);
  }

  // Also delete from user_recipes_v2. The id may be the row id OR a
  // local recipe id stored in local_recipe_data.id, and duplicate
  // sibling rows can reference the same global recipe under other ids
  // (the bug that left "deleted" recipes visible on profiles) - so
  // find every active row this recipe owns and delete them all.
  let deletedRowIds = [];
  try {
    const { data: rows } = await supabase
      .from('user_recipes_v2')
      .select('id, global_recipe_id, local_recipe_data')
      .eq('user_id', userId)
      .is('deleted_at', null);

    if (rows && rows.length > 0) {
      const direct = rows.filter(
        r => r.id === recipeId || r.local_recipe_data?.id === recipeId
      );
      const globalIds = new Set(direct.map(r => r.global_recipe_id).filter(Boolean));
      const matchingIds = rows
        .filter(r =>
          r.id === recipeId ||
          r.local_recipe_data?.id === recipeId ||
          (r.global_recipe_id && globalIds.has(r.global_recipe_id))
        )
        .map(r => r.id);

      if (matchingIds.length > 0) {
        const { error: v2Err } = await supabase
          .from('user_recipes_v2')
          .update({ deleted_at: deletedAt })
          .in('id', matchingIds);

        if (!v2Err) {
          log(`✅ Marked deleted in user_recipes_v2: ${recipeId} (${matchingIds.length} rows incl. duplicates)`);
          deletedRowIds = matchingIds;
          anySuccess = true;
        } else {
          console.error('❌ user_recipes_v2 delete failed:', v2Err);
        }
      }
    }
  } catch (err) {
    console.error('❌ user_recipes_v2 delete error:', err);
  }

  // Deleting a recipe also un-features it: featured_recipes stores raw
  // ids, and a stale id inflates the profile's featured count forever
  // while viewers see nothing for it. Best-effort - a failure here
  // never fails the delete.
  try {
    const { data: prof } = await supabase
      .from('user_profiles')
      .select('featured_recipes')
      .eq('user_id', userId)
      .single();
    const featured = prof?.featured_recipes || [];
    const next = featured.filter(id => id !== recipeId && !deletedRowIds.includes(id));
    if (next.length !== featured.length) {
      await supabase
        .from('user_profiles')
        .update({ featured_recipes: next })
        .eq('user_id', userId);
      log(`✅ Un-featured ${featured.length - next.length} deleted recipe(s)`);
    }
  } catch (err) {
    console.error('❌ featured cleanup error:', err);
  }

  if (!anySuccess) {
    throw new Error(`Failed to delete recipe ${recipeId} from any table`);
  }
};

/**
 * Sync recipes between local storage and Supabase
 * @param {string} userId - User's unique ID
 * @param {Array} localRecipes - Local recipes
 * @returns {Promise<Array>} Merged recipes
 */
export const syncRecipes = async (userId, localRecipes) => {
  try {
    log('🔄 Starting recipe sync...');
    log(`📦 Local recipes to sync: ${localRecipes.length}`);

    // Debug: Log deleted recipes
    const deletedLocal = localRecipes.filter(r => r.deletedAt);
    log(`🗑️ Locally deleted recipes: ${deletedLocal.length}`);
    deletedLocal.forEach(r => log(`  - "${r.title}" (deletedAt: ${r.deletedAt})`));

    // Ensure all local recipes have IDs (for pre-migration data)
    const localRecipesWithIds = localRecipes.map(recipe => {
      if (!recipe.id) {
        log(`⚠️ Recipe "${recipe.title}" missing ID, generating one...`);
        return {
          ...recipe,
          id: `recipe-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
          createdAt: recipe.createdAt || Date.now(),
          updatedAt: Date.now(),
        };
      }
      return recipe;
    });

    // Load ALL recipes from database (including deleted) to check sync status
    const { data: allDbData, error: allDbError } = await supabase
      .from('recipes')
      .select('id, deleted_at, updated_at')
      .eq('user_id', userId);

    if (allDbError) throw allDbError;

    const dbDeletedMap = new Map(allDbData.map(r => [r.id, r.deleted_at]));

    // Load non-deleted from database for merge
    const dbRecipes = await loadRecipesFromDatabase(userId);
    log(`☁️ Database recipes: ${dbRecipes.length}`);

    // Create maps for quick lookup
    const dbMap = new Map(dbRecipes.map(r => [r.id, r]));
    const localMap = new Map(localRecipesWithIds.map(r => [r.id, r]));

    const mergedRecipes = [];
    const recipesToUpload = [];
    const recipesToDelete = [];

    // Track locally deleted recipe IDs to ensure they don't come back
    const locallyDeletedIds = new Set(
      localRecipesWithIds.filter(r => r.deletedAt).map(r => r.id)
    );

    // Process local recipes
    localRecipesWithIds.forEach(localRecipe => {
      const dbRecipe = dbMap.get(localRecipe.id);
      const dbDeletedAt = dbDeletedMap.get(localRecipe.id);

      if (localRecipe.deletedAt) {
        // Recipe is deleted locally - ALWAYS keep local deleted version
        if (!dbDeletedAt) {
          // But not deleted in database - sync the deletion
          log(`🗑️ Syncing deletion for: "${localRecipe.title}"`);
          recipesToDelete.push(localRecipe.id);
        }
        // Keep in merged for "Recently Deleted" functionality
        mergedRecipes.push(localRecipe);
        return;
      }

      if (!dbRecipe) {
        // Not in V2 - check if it was deleted in old table before we upload
        if (dbDeletedAt) {
          log(`🗑️ Recipe "${localRecipe.title}" was deleted in DB (old table), propagating deletion to local`);
          mergedRecipes.push({
            ...localRecipe,
            deletedAt: new Date(dbDeletedAt).getTime(),
            updatedAt: Date.now(),
          });
          return;
        }
        // Only in local - upload it
        log(`📤 Uploading local recipe: "${localRecipe.title}"`);
        recipesToUpload.push(localRecipe);
        mergedRecipes.push(localRecipe);
      } else {
        // Exists in both - keep newer
        const localTime = localRecipe.updatedAt || localRecipe.createdAt || 0;
        const dbTime = dbRecipe.updatedAt || dbRecipe.createdAt || 0;

        if (localTime > dbTime) {
          recipesToUpload.push(localRecipe);
          // Carry over global auto-tags - they only live on the DB side,
          // so a locally-newer copy must not erase them
          mergedRecipes.push({
            ...localRecipe,
            globalTags: (localRecipe.globalTags && localRecipe.globalTags.length > 0)
              ? localRecipe.globalTags
              : dbRecipe.globalTags || [],
          });
        } else {
          mergedRecipes.push(dbRecipe);
        }
      }
    });

    // Add recipes only in database (not in local AND not locally deleted)
    dbRecipes.forEach(dbRecipe => {
      // Don't add back recipes that are locally deleted
      if (!localMap.has(dbRecipe.id) && !locallyDeletedIds.has(dbRecipe.id)) {
        mergedRecipes.push(dbRecipe);
      }
    });

    // Upload local changes
    if (recipesToUpload.length > 0) {
      log(`📤 Uploading ${recipesToUpload.length} recipes to database...`);
      await saveRecipesToDatabase(userId, recipesToUpload);
    } else {
      log('✓ No new recipes to upload');
    }

    // Sync deletions to database
    if (recipesToDelete.length > 0) {
      log(`🗑️ Syncing ${recipesToDelete.length} deletions to database...`);
      for (const recipeId of recipesToDelete) {
        await deleteRecipeFromDatabase(userId, recipeId);
      }
    }

    await AsyncStorage.setItem(LAST_SYNC_KEY, Date.now().toString());

    // Debug: Log merged results
    const deletedInMerged = mergedRecipes.filter(r => r.deletedAt);
    const activeInMerged = mergedRecipes.filter(r => !r.deletedAt);
    log(`✅ Sync complete. ${mergedRecipes.length} total recipes`);
    log(`   - Active: ${activeInMerged.length}, Deleted: ${deletedInMerged.length}`);

    // Deduplicate by globalRecipeId and ID (merge folders, keep newest)
    const deduped = [];
    const seenGlobalIds = new Map();
    const seenIds = new Map();

    for (const recipe of mergedRecipes) {
      const key = recipe.globalRecipeId || recipe.id;
      const map = recipe.globalRecipeId ? seenGlobalIds : seenIds;
      const existingIndex = map.get(key);

      if (existingIndex === undefined) {
        map.set(key, deduped.length);
        deduped.push(recipe);
      } else {
        const existing = deduped[existingIndex];
        // Merge folders
        const existingFolders = existing.folders || [existing.folder || 'All Recipes'];
        const newFolders = recipe.folders || [recipe.folder || 'All Recipes'];
        const mergedFolders = [...new Set([...existingFolders, ...newFolders])];

        // Keep the newer recipe but with merged folders
        const existingTime = existing.updatedAt || existing.createdAt || 0;
        const newTime = recipe.updatedAt || recipe.createdAt || 0;
        if (newTime > existingTime) {
          deduped[existingIndex] = { ...recipe, folders: mergedFolders, folder: mergedFolders.find(f => f !== 'All Recipes') || mergedFolders[0] };
        } else {
          existing.folders = mergedFolders;
          existing.folder = mergedFolders.find(f => f !== 'All Recipes') || mergedFolders[0];
        }
      }
    }

    if (deduped.length !== mergedRecipes.length) {
      log(`⚠️ Merged ${mergedRecipes.length - deduped.length} duplicate recipes`);
    }

    return deduped;
  } catch (error) {
    console.error('❌ Error syncing recipes:', error);
    throw error;
  }
};

/**
 * Save folders to database
 * @param {string} userId - User's unique ID
 * @param {Array} folders - Array of folder names
 */
export const saveFoldersToDatabase = async (userId, folders) => {
  try {
    const { error } = await supabase
      .from('user_settings')
      .upsert({
        user_id: userId,
        folders: folders,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'user_id' });

    if (error) throw error;

    log(`✅ Saved ${folders.length} folders`);
  } catch (error) {
    console.error('❌ Error saving folders:', error);
    throw error;
  }
};

/**
 * Load folders from database
 * @param {string} userId - User's unique ID
 * @returns {Promise<Array>} Array of folder names
 */
export const loadFoldersFromDatabase = async (userId) => {
  try {
    const { data, error } = await supabase
      .from('user_settings')
      .select('folders')
      .eq('user_id', userId)
      .single();

    if (error && error.code !== 'PGRST116') throw error;

    const folders = data?.folders || [];
    log(`✅ Loaded ${folders.length} folders`);
    return folders;
  } catch (error) {
    console.error('❌ Error loading folders:', error);
    return [];
  }
};

/**
 * Save tag search counts to database (user_settings.tag_search_counts)
 * @param {string} userId - User's unique ID
 * @param {Object} counts - { [tagLowercase]: { display, count, lastUsed } }
 */
export const saveTagSearchCountsToDatabase = async (userId, counts) => {
  try {
    const { error } = await supabase
      .from('user_settings')
      .upsert({
        user_id: userId,
        tag_search_counts: counts || {},
        updated_at: new Date().toISOString(),
      }, { onConflict: 'user_id' });

    if (error) throw error;
    return true;
  } catch (error) {
    console.error('❌ Error saving tag search counts:', error);
    return false;
  }
};

/**
 * Load tag search counts from database
 * @param {string} userId - User's unique ID
 * @returns {Promise<Object>} counts object (empty on error/missing)
 */
export const loadTagSearchCountsFromDatabase = async (userId) => {
  try {
    const { data, error } = await supabase
      .from('user_settings')
      .select('tag_search_counts')
      .eq('user_id', userId)
      .single();

    if (error && error.code !== 'PGRST116') throw error;

    return data?.tag_search_counts || {};
  } catch (error) {
    console.error('❌ Error loading tag search counts:', error);
    return {};
  }
};

/**
 * Delete ALL recipes for a user (hard delete from database)
 * Used when user clears all data
 * @param {string} userId - User's unique ID
 */
export const deleteAllRecipesFromDatabase = async (userId) => {
  try {
    const { error } = await supabase
      .from('recipes')
      .delete()
      .eq('user_id', userId);

    if (error) throw error;

    log(`✅ Deleted all recipes for user ${userId} from database`);
    return true;
  } catch (error) {
    console.error('❌ Error deleting all recipes:', error);
    throw error;
  }
};

// ============================================================================
// MIGRATION V2: Dual-write functions for global_recipes + user_recipes_v2
// These run in parallel with the existing recipes table during migration
// ============================================================================

/**
 * Check if a recipe URL already exists in global_recipes
 * @param {string} sourceUrl - The recipe URL to check
 * @returns {Promise<Object|null>} The global recipe if found, null otherwise
 */
export const findGlobalRecipeByUrl = async (sourceUrl) => {
  if (!sourceUrl) return null;

  try {
    const { data, error } = await supabase
      .from('global_recipes')
      .select('*')
      .eq('source_url', sourceUrl)
      .single();

    if (error && error.code === 'PGRST116') {
      // Not found
      return null;
    }
    if (error) throw error;

    return data;
  } catch (error) {
    console.error('❌ Error finding global recipe:', error);
    return null;
  }
};

/**
 * Fetch a global recipe by its id (for recipe deep links)
 * @param {string} globalRecipeId
 * @returns {Promise<Object|null>}
 */
/**
 * File an extraction-quality report: the imported text came out weird
 * (mangled subheadings, merged lines, grammar artifacts). Snapshots
 * the recipe's stored text so the occasional cleanup session can fix
 * records and improve RecipeExtractor without re-fetching the page.
 * Not moderation - that is submitContentReport in social.js.
 */
/**
 * Where this recipe's extraction report got to: 'open' | 'fixed' |
 * 'dismissed', or null if nobody has reported it. A recipe can only be
 * reported once, ever (sql/harden_extraction_reports.sql enforces it),
 * so any non-null status means the report option is gone for good.
 * Backed by a SECURITY DEFINER RPC so the reports stay private. Fails
 * to null - showing the report option when we could not check is
 * harmless, because the database refuses the duplicate anyway.
 */
export const getExtractionReportStatus = async (sourceUrl) => {
  try {
    if (!sourceUrl) return null;
    const { data, error } = await supabase.rpc('extraction_report_status', {
      p_source_url: sourceUrl,
    });
    if (error) return null;
    return data || null;
  } catch {
    return null;
  }
};

// Best-effort grab of the source page's raw ld+json blocks at REPORT
// time, so a report about MISSING content (dropped subheadings, lost
// sections) carries what the page actually said - the app only stores
// post-extraction text. Device fetches pass the bot walls that block
// our servers. Returns null on any failure; the report files anyway.
const fetchRawLdJson = async (sourceUrl) => {
  if (!sourceUrl || !/^https?:\/\//i.test(sourceUrl)) return null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    const res = await fetch(sourceUrl, {
      headers: { ...MIRROR_FETCH_HEADERS, Accept: 'text/html,*/*;q=0.8' },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      dbg('REPORT', 'ld+json fetch failed HTTP', res.status);
      return null;
    }
    const html = await res.text();
    const blocks = [];
    const re = /<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(html)) !== null) blocks.push(m[1].trim());
    if (blocks.length === 0) {
      dbg('REPORT', 'no ld+json blocks on page');
      return null;
    }
    // Cap so a pathological page can't bloat the report row. The
    // uncapped blocks ride along for refetchReportImage - the capped
    // string can end mid-block and stop parsing.
    const joined = JSON.stringify(blocks);
    return {
      json: joined.length > 150000 ? joined.slice(0, 150000) : joined,
      blocks,
    };
  } catch (err) {
    dbg('REPORT', 'ld+json fetch error:', err?.message);
    return null;
  }
};

// For IMAGE reports: download the photo the source page names right
// now, through the current mirror chain, so the report arrives with a
// working copy already in our bucket. Fixing it is then one UPDATE
// pointing image_url at fresh_image_url - no hand-converting and
// uploading files (the AVIF Taco Soup photo needed exactly that).
// Falls back to re-mirroring the image the app was showing, when it is
// still an external URL. Returns { source, fresh } or null.
const refetchReportImage = async (ldBlocks, displayedUrl) => {
  try {
    let source = null;
    const extractor = new RecipeExtractor();
    for (const block of ldBlocks || []) {
      try {
        const recipe = extractor.findRecipeInJSON(JSON.parse(block));
        source = recipe ? extractor.extractImageURL(recipe.image) : null;
        if (source) break;
      } catch {
        // one malformed block doesn't sink the rest
      }
    }
    if (!source && displayedUrl && /^https?:\/\//i.test(displayedUrl) && !displayedUrl.includes('.supabase.co/')) {
      source = displayedUrl;
    }
    if (!source) return null;

    const mirrored = await mirrorImageToStorage(source);
    const fresh = mirrored && mirrored.includes('.supabase.co/') ? mirrored : null;
    dbg('REPORT', 'image refetch', fresh ? 'ok' : 'failed', 'from', source);
    return { source, fresh };
  } catch (err) {
    dbg('REPORT', 'image refetch error:', err?.message);
    return null;
  }
};

// Caption-based imports (Instagram) keep no source text - the caption
// goes through the AI extractor and is gone. Reports carry it instead,
// or a fix session has nothing to compare the recipe against.
const fetchReportCaption = async (sourceUrl) => {
  if (!isInstagramUrl(sourceUrl)) return null;
  try {
    const post = await fetchInstagramPost(sourceUrl);
    return post?.caption || null;
  } catch (err) {
    dbg('REPORT', 'caption refetch failed:', err?.message);
    return null;
  }
};

/**
 * @param {string|null} sourceCaption - the caption a caption import
 *   already has in hand (saves refetching it)
 */
export const reportExtractionIssue = async (reporterId, recipe, issueNote = null, sourceCaption = null) => {
  try {
    const sourceUrl = recipe.url || recipe.sourceUrl || recipe.source_url || null;

    // The database allows one user report per recipe, ever. Ask first
    // so a duplicate doesn't spend up to 15s fetching the page for a
    // report that will be refused. (Auto-filed failures - issue_note
    // prefixed 'auto:' - skip this: they have their own slot, and the
    // insert below refuses repeats.)
    if (!(issueNote && issueNote.startsWith('auto:')) && sourceUrl) {
      const existing = await getExtractionReportStatus(sourceUrl);
      if (existing) return { success: false, duplicate: true, status: existing };
    }

    // Scans and customs have app-minted URLs - there is no page to
    // fetch, the snapshot of the stored text is the whole evidence
    const internalSource = isInternalUrl(sourceUrl);
    const caption = sourceCaption || (internalSource ? null : await fetchReportCaption(sourceUrl));
    // Instagram pages carry no recipe ld+json - skip that fetch
    const ld = (caption || internalSource) ? null : await fetchRawLdJson(sourceUrl);
    const rawLdJson = ld?.json || null;

    const displayedImage = recipe.image_url || recipe.imageUrl || null;
    const imageReport = !!issueNote && issueNote.startsWith('user:') && /\bimage\b/.test(issueNote);
    const refetched = imageReport ? await refetchReportImage(ld?.blocks, displayedImage) : null;

    const { error } = await supabase.from('extraction_reports').insert({
      reporter_id: reporterId,
      global_recipe_id: recipe.global_recipe_id || recipe.globalRecipeId || null,
      source_url: sourceUrl,
      recipe_title: recipe.title || 'Untitled',
      issue_note: issueNote,
      raw_ld_json: rawLdJson,
      recipe_snapshot: {
        title: recipe.title || null,
        // 'scan' | 'manual' | null - tells the fixer whether there is
        // a source page at all
        ...(recipe.source ? { source: recipe.source } : {}),
        servings: recipe.servings || null,
        total_time: recipe.total_time || recipe.totalTime || null,
        // What the reporter's app is actually displaying - without it an
        // image report says "wrong image" but not WHICH image
        image_url: displayedImage,
        ...(caption ? { source_caption: String(caption).slice(0, 9000) } : {}),
        // Image reports only: the page's current photo URL, and a fresh
        // copy of it already uploaded to our bucket (null if every
        // mirror method failed)
        ...(imageReport ? {
          source_image_url: refetched?.source || null,
          fresh_image_url: refetched?.fresh || null,
        } : {}),
        ingredients: recipe.ingredients || null,
        instructions: recipe.instructions || null,
        nutrition: recipe.nutrition || null,
      },
      status: 'open',
    });
    if (error) {
      // 23505 = the one-report-per-recipe unique index
      if (error.code === '23505') return { success: false, duplicate: true, status: 'open' };
      if (/rate_limited/.test(error.message || '')) return { success: false, rateLimited: true };
      console.error('❌ Failed to file extraction report:', error);
      return { success: false };
    }
    return { success: true };
  } catch (err) {
    console.error('❌ reportExtractionIssue error:', err);
    return { success: false };
  }
};

export const getGlobalRecipeById = async (globalRecipeId) => {
  if (!globalRecipeId) return null;
  try {
    const { data, error } = await supabase
      .from('global_recipes')
      .select('*')
      .eq('id', globalRecipeId)
      .single();

    if (error && error.code === 'PGRST116') return null;
    if (error) throw error;
    return data;
  } catch (error) {
    console.error('❌ Error fetching global recipe by id:', error);
    return null;
  }
};

// Browser-identifying headers for the device-side image download -
// the same disguise that lets RecipeExtractor fetch the recipe HTML
// past these sites' bot walls
const MIRROR_FETCH_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36',
  // No image/avif: CDNs that negotiate formats (hips.hearstapps.com
  // for thepioneerwoman.com) then send AVIF, which React Native's
  // Android image pipeline (Fresco) cannot decode - the photo renders
  // blank. WebP and JPEG display everywhere.
  Accept: 'image/webp,image/apng,image/jpeg,image/png,image/*;q=0.8',
};

const MIRROR_EXT_BY_TYPE = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const MIRROR_MAX_BYTES = 10 * 1024 * 1024;

const base64ToBytes = (b64) => {
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const clean = b64.replace(/[^A-Za-z0-9+/]/g, '');
  const bytes = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let p = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const a = chars.indexOf(clean[i]);
    const b = chars.indexOf(clean[i + 1]);
    const c = chars.indexOf(clean[i + 2]);
    const d = chars.indexOf(clean[i + 3]);
    bytes[p++] = (a << 2) | (b >> 4);
    if (c >= 0) bytes[p++] = ((b & 15) << 4) | (c >> 2);
    if (d >= 0) bytes[p++] = ((c & 3) << 6) | d;
  }
  return bytes.subarray(0, p);
};

/**
 * Upload base64 image bytes to the recipe-images bucket as the
 * signed-in user and return the public URL. Shared tail of every
 * mirror path. Requires the storage insert policy in
 * sql/add_recipe_images_bucket.sql.
 */
const uploadMirrorBase64 = async (base64, rawContentType) => {
  const { data: userData } = await supabase.auth.getUser();
  const uid = userData?.user?.id;
  if (!uid) {
    dbg('MIRROR', 'no signed-in user, skipping upload');
    return null;
  }

  const contentType =
    String(rawContentType || '').split(';')[0].trim().toLowerCase() || 'image/jpeg';
  if (!contentType.startsWith('image/')) {
    dbg('MIRROR', 'not an image:', contentType);
    return null;
  }
  // A CDN can ignore our Accept header. Never store a format Android
  // cannot show - returning null moves the mirror chain on to its next
  // method instead of saving a photo that renders blank.
  if (contentType === 'image/avif' || contentType === 'image/heic' || contentType === 'image/heif') {
    dbg('MIRROR', 'refusing undisplayable format:', contentType);
    return null;
  }

  const bytes = base64ToBytes(base64);
  if (!bytes.byteLength || bytes.byteLength > MIRROR_MAX_BYTES) {
    dbg('MIRROR', 'bad byte size:', bytes.byteLength);
    return null;
  }
  dbg('MIRROR', 'size', bytes.byteLength, 'bytes');

  const body =
    bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer
      : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const ext = MIRROR_EXT_BY_TYPE[contentType] || 'jpg';
  const path = `${uid}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;

  const { error: upErr } = await supabase.storage
    .from('recipe-images')
    .upload(path, body, { contentType, upsert: false });
  if (upErr) {
    dbg('MIRROR', 'storage upload FAILED:', upErr.message);
    return null;
  }
  dbg('MIRROR', 'storage upload ok:', path);

  const { data: pub } = supabase.storage.from('recipe-images').getPublicUrl(path);
  return pub?.publicUrl || null;
};

/**
 * Device-side mirror: the PHONE downloads the image (its fetch
 * demonstrably passes the bot walls - it is how recipe HTML gets
 * extracted at all) and uploads the bytes to our bucket.
 */
const mirrorImageFromDevice = async (downloadUrl, label = 'direct') => {
  const tmp = `${FileSystem.cacheDirectory}mirror-${Date.now()}`;
  try {
    const dl = await FileSystem.downloadAsync(downloadUrl, tmp, {
      headers: MIRROR_FETCH_HEADERS,
    });
    if (dl.status !== 200) {
      dbg('MIRROR', label, 'download failed HTTP', dl.status, downloadUrl);
      return null;
    }
    const hdrs = dl.headers || {};
    const rawType = hdrs['Content-Type'] || hdrs['content-type'] || '';
    dbg('MIRROR', label, 'download ok', rawType || 'no type');

    const info = await FileSystem.getInfoAsync(tmp);
    if (!info.exists || !info.size || info.size > MIRROR_MAX_BYTES) {
      dbg('MIRROR', label, 'download bad size:', info.size);
      return null;
    }

    const base64 = await FileSystem.readAsStringAsync(tmp, {
      encoding: FileSystem.EncodingType.Base64,
    });
    return await uploadMirrorBase64(base64, rawType);
  } catch (err) {
    dbg('MIRROR', label, 'device mirror error:', err?.message);
    return null;
  } finally {
    FileSystem.deleteAsync(tmp, { idempotent: true }).catch(() => {});
  }
};

/**
 * Copy an external recipe photo into our own storage and return the
 * re-hosted public URL. Bot-walled CDNs (Akamai fronting
 * food.fnr.sndimg.com) refuse the app's HTTP stack outright - TLS
 * fingerprinting, so headers don't help - and datacenter IPs too.
 * Chain: direct device download, then hidden WebView (Chromium's
 * own stack, see HiddenImageFetcher), then the wsrv.nl image proxy,
 * then the mirror-image Edge Function.
 * Best-effort: any failure returns the original URL unchanged.
 * Local file:// and data: URIs pass through.
 */
/**
 * Promote a freshly mirrored image to the shared global record, so one
 * phone's heal fixes the photo for shared cookbooks, profiles and the
 * feed too. Server-guarded (sql/heal_global_recipe_image.sql): storage
 * URLs only, never overwrites an already-mirrored image, holder only.
 */
export const healGlobalRecipeImage = async (globalRecipeId, mirroredUrl) => {
  try {
    const { data, error } = await supabase.rpc('heal_global_recipe_image', {
      p_global_id: globalRecipeId,
      p_image_url: mirroredUrl,
    });
    if (error) {
      log('🩹 Global image heal refused:', error.message);
      return false;
    }
    return data === true;
  } catch (err) {
    console.error('❌ healGlobalRecipeImage error:', err);
    return false;
  }
};

export const mirrorImageToStorage = async (imageUrl) => {
  try {
    if (!imageUrl || typeof imageUrl !== 'string') return imageUrl;
    if (!/^https?:\/\//i.test(imageUrl)) return imageUrl;
    if (imageUrl.includes('.supabase.co/')) return imageUrl;

    // 1. Device download + upload (passes bot walls the app can pass)
    dbg('MIRROR', 'start:', imageUrl);
    const deviceUrl = await mirrorImageFromDevice(imageUrl);
    if (deviceUrl) {
      dbg('MIRROR', 'SUCCESS via device:', deviceUrl);
      return deviceUrl;
    }

    // 2. Hidden WebView download. Akamai fingerprints the app's
    // TLS/HTTP2 stack itself (Chrome passes, okhttp gets 403 no
    // matter the headers), but the system WebView IS Chromium - its
    // download is indistinguishable from the Chrome that works.
    const webviewFetch = getWebViewImageFetcher();
    if (webviewFetch) {
      try {
        dbg('MIRROR', 'webview attempt');
        const fetched = await webviewFetch(imageUrl);
        if (fetched?.base64) {
          const webviewUrl = await uploadMirrorBase64(fetched.base64, fetched.contentType);
          if (webviewUrl) {
            dbg('MIRROR', 'SUCCESS via webview:', webviewUrl);
            return webviewUrl;
          }
        }
      } catch (err) {
        dbg('MIRROR', 'webview failed:', err?.message || String(err));
      }
    } else {
      dbg('MIRROR', 'no webview fetcher registered');
    }

    // 3. Device download through a public image proxy (long shot:
    // Food Network geo-blocks wsrv's EU servers with 451, but other
    // CDNs may let it through).
    // output=jpg so the proxy transcodes whatever the CDN hands it
    const proxied = `https://wsrv.nl/?url=${encodeURIComponent(imageUrl)}&output=jpg`;
    const proxyUrl = await mirrorImageFromDevice(proxied, 'proxy');
    if (proxyUrl) {
      dbg('MIRROR', 'SUCCESS via wsrv proxy:', proxyUrl);
      return proxyUrl;
    }

    // 4. Server-side fetch via Edge Function
    const { data, error } = await supabase.functions.invoke('mirror-image', {
      body: { url: imageUrl },
    });
    if (error || !data?.success || !data?.url) {
      dbg('MIRROR', 'edge fallback failed:', error?.message || data?.error || 'unknown');
      return imageUrl;
    }
    dbg('MIRROR', 'SUCCESS via edge function:', data.url);
    return data.url;
  } catch (err) {
    dbg('MIRROR', 'mirror failed:', err?.message);
    return imageUrl;
  }
};

/**
 * Create a new global recipe entry
 * @param {Object} recipe - Recipe data
 * @returns {Promise<Object|null>} The created global recipe
 */
export const createGlobalRecipe = async (recipe) => {
  const sourceUrl = recipe.url || recipe.sourceUrl || recipe.source_url;
  if (!sourceUrl) return null;

  try {
    // Serialize ingredients/instructions as JSON
    let ingredients = recipe.ingredients;
    if (typeof ingredients === 'object' && ingredients !== null) {
      ingredients = ingredients;
    } else if (typeof ingredients === 'string') {
      try {
        ingredients = JSON.parse(ingredients);
      } catch {
        ingredients = { main: ingredients.split('\n').filter(l => l.trim()) };
      }
    }

    let instructions = recipe.instructions;
    if (typeof instructions === 'string') {
      try {
        instructions = JSON.parse(instructions);
      } catch {
        instructions = instructions.split('\n').filter(l => l.trim());
      }
    }

    // High-confidence auto-tags, computed once and stored on the global
    // (shared, unchanging) version of the recipe
    const autoTags = getHighConfidenceTags({
      title: recipe.title,
      instructions: instructions,
      prep_time: recipe.prep_time || recipe.prepTime,
      cook_time: recipe.cook_time || recipe.cookTime,
      total_time: recipe.total_time || recipe.totalTime,
    });

    // Re-host the photo in our bucket so hostile CDNs and dead links
    // can't blank it later (best-effort - falls back to the original)
    const mirroredImage = await mirrorImageToStorage(
      recipe.imageUrl || recipe.image_url || recipe.image || null
    );

    const { data, error } = await supabase
      .from('global_recipes')
      .insert({
        source_url: sourceUrl,
        title: recipe.title || 'Untitled Recipe',
        ingredients: ingredients,
        instructions: instructions,
        image_url: mirroredImage,
        prep_time: recipe.prep_time || recipe.prepTime || null,
        cook_time: recipe.cook_time || recipe.cookTime || null,
        total_time: recipe.total_time || recipe.totalTime || null,
        servings: recipe.servings || null,
        nutrition: recipe.nutrition || null,
        author: recipe.author || null,
        description: recipe.description || null,
        cuisine: recipe.cuisine || null,
        category: recipe.category || null,
        tags: autoTags,
      })
      .select()
      .single();

    if (error) {
      // If duplicate key error, recipe already exists - fetch it
      if (error.code === '23505') {
        log('🔄 Global recipe already exists, fetching...');
        return await findGlobalRecipeByUrl(sourceUrl);
      }
      throw error;
    }

    log(`✅ Created global recipe: ${recipe.title}`);
    return data;
  } catch (error) {
    console.error('❌ Error creating global recipe:', error);
    return null;
  }
};

/**
 * Save to user_recipes_v2 table (dual-write)
 * @param {string} userId - User's unique ID
 * @param {Object} recipe - Recipe data
 * @param {string|null} globalRecipeId - ID of global recipe (null for manual recipes)
 */
export const saveToUserRecipesV2 = async (userId, recipe, globalRecipeId = null, rowId = null) => {
  try {
    // For manual recipes (no URL), store full data in local_recipe_data
    let localRecipeData = null;
    if (!globalRecipeId) {
      // Serialize ingredients/instructions
      let ingredients = recipe.ingredients;
      if (typeof ingredients === 'object' && ingredients !== null) {
        ingredients = ingredients;
      } else if (typeof ingredients === 'string') {
        try {
          ingredients = JSON.parse(ingredients);
        } catch {
          ingredients = { main: ingredients.split('\n').filter(l => l.trim()) };
        }
      }

      let instructions = recipe.instructions;
      if (typeof instructions === 'string') {
        try {
          instructions = JSON.parse(instructions);
        } catch {
          instructions = instructions.split('\n').filter(l => l.trim());
        }
      }

      localRecipeData = {
        id: recipe.id,
        title: recipe.title,
        ingredients: ingredients,
        instructions: instructions,
        source: recipe.source || null, // 'manual' | 'scan' | null
        image_url: recipe.imageUrl || recipe.image_url || recipe.image || null,
        folders: recipe.folders || (recipe.folder ? [recipe.folder] : ['All Recipes']),
        folder: recipe.folder || recipe.folders?.[0] || 'All Recipes',
        prep_time: recipe.prep_time || recipe.prepTime || null,
        cook_time: recipe.cook_time || recipe.cookTime || null,
        total_time: recipe.total_time || recipe.totalTime || null,
        servings: recipe.servings || null,
        nutrition: recipe.nutrition || null,
        createdBy: recipe.createdBy || null,
        createdAt: recipe.createdAt || Date.now(),
        isPrivate: recipe.isPrivate || false,
      };
    }

    // Build local_edits with variants support
    let localEdits = null;

    if (recipe.variants && recipe.variants.length > 0) {
      // New variants format
      localEdits = {
        variants: recipe.variants,
        selectedVariantId: recipe.selectedVariantId || null,
      };
    } else if (recipe.hasEdits && recipe.editedVersion) {
      // Legacy single-edit format - convert to variant
      localEdits = {
        variants: [{
          id: 'default-edit',
          name: 'My Edits',
          edits: {
            title: recipe.editedVersion?.title,
            ingredients: recipe.editedVersion?.ingredients,
            instructions: recipe.editedVersion?.instructions,
          },
          createdAt: Date.now(),
        }],
        selectedVariantId: recipe.viewingOriginal ? null : 'default-edit',
        // Preserve edit history for migration
        editHistory: recipe.editHistory || [],
      };
    }

    // User-entered nutrition rides in local_edits so it survives on
    // global-linked rows (scans/customs), where local_recipe_data is null
    if (recipe.customNutrition) {
      localEdits = { ...(localEdits || {}), customNutrition: recipe.customNutrition };
    }
    // Same for a photo the user attached to a scanned/custom recipe -
    // without this it reverts to the global image on the next reload
    if (recipe.customImage) {
      localEdits = { ...(localEdits || {}), customImage: recipe.customImage };
    }

    const { error } = await supabase
      .from('user_recipes_v2')
      .upsert({
        // rowId lets the dual-writer target an EXISTING row for this
        // recipe when the local id has drifted from it - upserting the
        // local id blindly minted sibling rows for the same recipe
        id: rowId || recipe.id,
        user_id: userId,
        global_recipe_id: globalRecipeId,
        local_recipe_data: localRecipeData,
        local_edits: localEdits,
        folders: recipe.folders || [recipe.folder || 'All Recipes'],
        folder: recipe.folder || recipe.folders?.[0] || 'All Recipes',
        tags: recipe.tags || [],
        is_favorite: recipe.isFavorite || false,
        // The enforcement bit: RLS on user_recipes_v2 refuses this row
        // to other users when true (sql/enforce_recipe_privacy.sql).
        // Folder privacy is computed live inside the policy, not here.
        is_private: recipe.isPrivate || false,
        notes: recipe.notes || null,
        imported_from: recipe.importedFrom || null,
        imported_at: recipe.importedAt ? new Date(recipe.importedAt).toISOString() : null,
        deleted_at: recipe.deletedAt ? new Date(recipe.deletedAt).toISOString() : null,
        created_at: recipe.createdAt ? new Date(recipe.createdAt).toISOString() : new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }, { onConflict: 'id' });

    if (error) throw error;

    log(`✅ [V2] Saved to user_recipes_v2: ${recipe.title}`);
    return true;
  } catch (error) {
    console.error('❌ [V2] Error saving to user_recipes_v2:', error);
    // Don't throw - this is dual-write, old table is still primary
    return false;
  }
};

/**
 * Dual-write: Save recipe to both old and new tables
 * @param {string} userId - User's unique ID
 * @param {Object} recipe - Recipe data
 */
export const saveRecipeWithDualWrite = async (userId, recipe) => {
  // 1. Save to OLD table (primary - existing behavior)
  await saveRecipeToDatabase(userId, recipe);

  // 2. Save to NEW tables (secondary - migration)
  try {
    let sourceUrl = recipe.url || recipe.sourceUrl || recipe.source_url;
    let globalRecipeId = null;

    // User-created recipes: either no URL at all, or one the app minted
    // itself. addRecipe now mints it up front so the in-memory recipe is
    // complete immediately, but older rows and offline creations still
    // arrive without one - both take this same path.
    if (!sourceUrl || isInternalUrl(sourceUrl)) {
      // Internal source URL for user-created recipes (see constants/app.js)
      sourceUrl = sourceUrl || buildInternalRecipeUrl(userId, recipe.id);

      // Add creator info to recipe for global entry
      const recipeWithSource = {
        ...recipe,
        source_url: sourceUrl,
        author: recipe.createdBy?.username || `${APP_NAME} User`,
      };

      // Check if this manual recipe already exists globally
      let globalRecipe = await findGlobalRecipeByUrl(sourceUrl);

      if (!globalRecipe) {
        globalRecipe = await createGlobalRecipe(recipeWithSource);
      } else {
        // Owner-controlled global entry (internal source URL): keep its
        // photo in sync when the user adds/changes/removes one later
        const currentImage = recipe.imageUrl || recipe.image_url || recipe.image || null;
        if ((globalRecipe.image_url || null) !== currentImage) {
          await supabase
            .from('global_recipes')
            .update({ image_url: currentImage })
            .eq('id', globalRecipe.id);
          log('🖼️ Updated global recipe photo');
        }
      }

      globalRecipeId = globalRecipe?.id || null;
    } else {
      // External URL - check if global recipe exists
      let globalRecipe = await findGlobalRecipeByUrl(sourceUrl);

      if (!globalRecipe) {
        // The global entry is the SHARED copy handed to everyone who
        // imports this URL later, so it must be what the site
        // published. Whoever imports first would otherwise bake their
        // own edits into it - a retitled recipe would arrive retitled
        // for every future user. Their edits stay on their own row in
        // user_recipes_v2.
        const published = recipe.originalRecipe
          ? { ...recipe, ...recipe.originalRecipe, url: sourceUrl, source_url: sourceUrl }
          : recipe;
        globalRecipe = await createGlobalRecipe(published);
      } else if (
        // Self-heal entries created before image mirroring existed (or
        // while the mirror was failing): still pointing at an external
        // CDN - try moving the photo into our bucket now
        globalRecipe.image_url &&
        /^https?:\/\//i.test(globalRecipe.image_url) &&
        !globalRecipe.image_url.includes('.supabase.co/')
      ) {
        const mirrored = await mirrorImageToStorage(globalRecipe.image_url);
        if (mirrored && mirrored !== globalRecipe.image_url) {
          await supabase
            .from('global_recipes')
            .update({ image_url: mirrored })
            .eq('id', globalRecipe.id);
          log('🖼️ Mirrored existing global recipe photo');
        }
      }

      globalRecipeId = globalRecipe?.id || null;
    }

    // One recipe = one active row. If an active row already references
    // this global recipe under a different id (re-import, backup
    // import, sync id drift), write to THAT row instead of minting a
    // sibling - sibling rows showed as duplicate recipes on profiles.
    let rowId = null;
    if (globalRecipeId) {
      const { data: existing } = await supabase
        .from('user_recipes_v2')
        .select('id')
        .eq('user_id', userId)
        .eq('global_recipe_id', globalRecipeId)
        .is('deleted_at', null)
        .neq('id', recipe.id)
        .limit(1);
      if (existing && existing.length > 0) {
        rowId = existing[0].id;
        log(`🔁 [DUAL] Reusing existing v2 row ${rowId} for this recipe`);
      }
    }

    // Save to user_recipes_v2
    await saveToUserRecipesV2(userId, recipe, globalRecipeId, rowId);

    log(`✅ [DUAL] Recipe saved to both tables: ${recipe.title}`);
  } catch (error) {
    // Log but don't fail - old table write succeeded
    console.error('⚠️ [DUAL] V2 write failed (old table succeeded):', error);
  }
};

export default {
  saveRecipesToDatabase,
  loadRecipesFromDatabase,
  saveRecipeToDatabase,
  deleteRecipeFromDatabase,
  reportExtractionIssue,
  deleteAllRecipesFromDatabase,
  syncRecipes,
  saveFoldersToDatabase,
  loadFoldersFromDatabase,
  saveTagSearchCountsToDatabase,
  loadTagSearchCountsFromDatabase,
  // V2 Migration exports
  findGlobalRecipeByUrl,
  getGlobalRecipeById,
  createGlobalRecipe,
  saveToUserRecipesV2,
  saveRecipeWithDualWrite,
};
