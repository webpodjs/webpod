use std::rc::Rc;

use js_sys::{Array, Uint8Array};
use wasm_bindgen::closure::Closure;
use wasm_bindgen::{JsCast, JsValue};
use web_sys::{IdbDatabase, IdbKeyRange, IdbObjectStore, IdbTransactionMode};

use super::js::{indexed_db, js_err, request_done, transaction_done};
use crate::error::Result;
use crate::snapshot::BlobStore;

const STORE: &str = "blobs";

/// A [`BlobStore`] in IndexedDB (one object store, string keys): the snapshot store where OPFS
/// does not work (Safari private windows, WebKit temporary profiles). A clone is another handle
/// on the same connection.
#[derive(Clone)]
pub struct IdbBlobStore {
    db: Rc<Connection>,
}

/// The database connection, closed when the last handle on it goes.
struct Connection(IdbDatabase);

impl Drop for Connection {
    fn drop(&mut self) {
        self.0.close();
    }
}

impl IdbBlobStore {
    pub async fn open(name: &str) -> Result<Self> {
        let req = indexed_db()?.open_with_u32(name, 1).map_err(js_err)?;
        let upgrade_req = req.clone();
        let on_upgrade = Closure::<dyn FnMut()>::new(move || {
            if let Ok(db) = upgrade_req
                .result()
                .and_then(|r| r.dyn_into::<IdbDatabase>())
            {
                if !db.object_store_names().contains(STORE) {
                    let _ = db.create_object_store(STORE);
                }
            }
        });
        req.set_onupgradeneeded(Some(on_upgrade.as_ref().unchecked_ref()));
        let db = request_done(&req).await;
        req.set_onupgradeneeded(None);
        drop(on_upgrade);
        Ok(Self {
            db: Rc::new(Connection(db?.unchecked_into())),
        })
    }

    fn store(&self, mode: IdbTransactionMode) -> Result<(web_sys::IdbTransaction, IdbObjectStore)> {
        let tx = self
            .db
            .0
            .transaction_with_str_and_mode(STORE, mode)
            .map_err(js_err)?;
        let store = tx.object_store(STORE).map_err(js_err)?;
        Ok((tx, store))
    }
}

impl BlobStore for IdbBlobStore {
    async fn get(&mut self, key: &str) -> Result<Option<Vec<u8>>> {
        let (_tx, store) = self.store(IdbTransactionMode::Readonly)?;
        let v = request_done(&store.get(&JsValue::from_str(key)).map_err(js_err)?).await?;
        Ok(if v.is_undefined() {
            None
        } else {
            Some(Uint8Array::new(&v).to_vec())
        })
    }

    async fn put(&mut self, key: &str, data: &[u8]) -> Result<()> {
        let (tx, store) = self.store(IdbTransactionMode::Readwrite)?;
        store
            .put_with_key(&Uint8Array::from(data), &JsValue::from_str(key))
            .map_err(js_err)?;
        transaction_done(&tx).await
    }

    async fn contains(&mut self, key: &str) -> Result<bool> {
        let (_tx, store) = self.store(IdbTransactionMode::Readonly)?;
        let n = request_done(
            &store
                .count_with_key(&JsValue::from_str(key))
                .map_err(js_err)?,
        )
        .await?;
        Ok(n.as_f64().unwrap_or(0.0) > 0.0)
    }

    async fn delete(&mut self, key: &str) -> Result<()> {
        let (tx, store) = self.store(IdbTransactionMode::Readwrite)?;
        store.delete(&JsValue::from_str(key)).map_err(js_err)?;
        transaction_done(&tx).await
    }

    async fn list(&mut self, prefix: &str) -> Result<Vec<String>> {
        let (_tx, store) = self.store(IdbTransactionMode::Readonly)?;
        // Keys in [prefix/, prefix0): '0' sorts right after '/'.
        let range = IdbKeyRange::bound(&format!("{prefix}/").into(), &format!("{prefix}0").into())
            .map_err(js_err)?;
        let keys: Array = request_done(&store.get_all_keys_with_key(&range).map_err(js_err)?)
            .await?
            .unchecked_into();
        let p = prefix.len() + 1;
        Ok(keys
            .iter()
            .filter_map(|k| k.as_string())
            .filter(|k| !k[p..].contains('/'))
            .collect())
    }
}
