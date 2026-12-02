// One source for the Kroger shapes: the K1 specs import this module, so it
// re-exports the production types instead of keeping a second copy that would
// drift from the recorded response shape.

export type {
  KrogerLocation,
  KrogerProduct,
  KrogerProductItem,
  KrogerTokenResponse,
  Modality,
  StockLevel,
} from '../types';
