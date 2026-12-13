export type SessionRole = 'driver' | 'admin';
export type CityRole = 'viewer' | 'operator' | 'manager';
export type SaleChannel = 'GARAGE' | 'EMERGENCY_CALL_OUT';
export type TyreSeason = 'allseason' | 'summer' | 'winter';
export type StockSeasonFilter = 'all' | TyreSeason;
export type StockSortOption = 'size' | 'brand' | 'stock' | 'season';

export interface StockUser {
  id: string;
  email: string;
  name: string;
  role: SessionRole;
  driverId?: string;
}

export interface LoginResponse {
  token: string;
  user: StockUser;
}

export interface StockCity {
  id: string;
  slug: string;
  name: string;
  isActive: boolean;
  roleInCity: CityRole;
}

export interface StockShift {
  id: string;
  userId: string | null;
  cityId: string | null;
  citySlug?: string;
  cityName?: string;
  startedAt: string | null;
  endedAt: string | null;
  status: 'active' | 'ended';
}

export interface StockWorker {
  driverId: string;
  userId: string;
  name: string;
  email: string;
  phone: string | null;
  isOnline: boolean;
  status: string;
  activeShift: StockShift | null;
}

export interface InventoryItem {
  balanceId: string;
  cityId: string;
  tyreProductId: string;
  product: {
    brand: string;
    pattern: string;
    sizeDisplay: string;
    season: TyreSeason | null;
    priceNew: number | null;
    availableNew: boolean;
  };
  currentStock: number;
  reservedStock: number;
  availableStock: number;
  orderedStock: number;
  minStock: number;
  targetStock: number;
  suggestedBuy: number;
  updatedAt: string | null;
}

export interface StockMovement {
  id: string;
  idempotencyKey?: string | null;
  cityId?: string;
  tyreProductId?: string;
  shiftId?: string | null;
  movementType: string;
  quantityDelta: number;
  previousBalance: number;
  resultingBalance: number;
  actorName: string | null;
  saleChannel: SaleChannel | null;
  occurredAt: string | null;
  product: {
    brand: string;
    pattern: string;
    sizeDisplay: string;
  };
}

export interface InventorySummary {
  current: number;
  available: number;
  reserved: number;
  toBuy: number;
  totalProducts: number;
}

export interface InventoryPage {
  items: InventoryItem[];
  totalCount: number;
  page: number;
  totalPages: number;
  summary: InventorySummary;
}

export type MovementType = 'SALE' | 'RECEIVED' | 'DAMAGED' | 'CORRECTION' | 'RETURN';

export interface MovementDraft {
  movementType: MovementType;
  quantity: number;
  direction: 'add' | 'reduce';
  saleChannel: SaleChannel;
  bookingId: string;
  note: string;
}

export interface MovementPayload {
  cityId: string;
  tyreProductId: string;
  movementType: MovementType;
  quantityDelta: number;
  shiftId?: string | null;
  workerUserId?: string | null;
  saleChannel?: SaleChannel | null;
  bookingId?: string | null;
  note?: string | null;
  reason?: string | null;
  idempotencyKey: string;
}

export interface NewTyreInput {
  size: string;
  brand: string;
  season: TyreSeason;
}

export interface NewTyreResult {
  tyreProductId: string;
  sizeDisplay: string;
  brand: string;
  created: boolean;
  addedToCity: boolean;
}
