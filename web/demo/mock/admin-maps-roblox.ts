/**
 * Demo handlers for the "admin-maps-roblox" domain: the admin side (settings, alert rules, backend stats, audit log,
 * backups, trusted browsers, storage), the maps (The Prison's exported map) and what the backend asks Roblox for
 * (products, acquisition, demographics). Each part registers its routes on import.
 */
import "./access";
import "./admin";
import "./maps";
import "./roblox";
