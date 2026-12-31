pub mod quantize;
pub mod registry;
pub mod sqlite_vec;

pub use registry::{NamespaceVectorRegistry, NamespaceVectorSpec};
pub use sqlite_vec::{vec_table_name_for_namespace, SqliteVecIndex};
