use locus_core::LocusError;
use napi::bindgen_prelude::{AsyncTask, Env, Error, Result, Task, ToNapiValue, TypeName};

use crate::types::to_napi_err;

pub struct CoreTask<Out, Js>
where
    Out: Send + 'static,
    Js: ToNapiValue + TypeName + 'static,
{
    compute_fn: Option<Box<dyn FnOnce() -> std::result::Result<Out, LocusError> + Send>>,
    resolve_fn: fn(Out) -> Result<Js>,
}

impl<Out, Js> CoreTask<Out, Js>
where
    Out: Send + 'static,
    Js: ToNapiValue + TypeName + 'static,
{
    pub fn new<F>(compute_fn: F, resolve_fn: fn(Out) -> Result<Js>) -> Self
    where
        F: FnOnce() -> std::result::Result<Out, LocusError> + Send + 'static,
    {
        Self {
            compute_fn: Some(Box::new(compute_fn)),
            resolve_fn,
        }
    }
}

impl<Out, Js> Task for CoreTask<Out, Js>
where
    Out: Send + 'static,
    Js: ToNapiValue + TypeName + 'static,
{
    type Output = Out;
    type JsValue = Js;

    fn compute(&mut self) -> Result<Self::Output> {
        let f = self
            .compute_fn
            .take()
            .ok_or_else(|| Error::from_reason("[SQL_ERROR] task already executed"))?;
        f().map_err(to_napi_err)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        (self.resolve_fn)(output)
    }
}

pub fn spawn_task<Out, Js, F>(
    compute_fn: F,
    resolve_fn: fn(Out) -> Result<Js>,
) -> AsyncTask<CoreTask<Out, Js>>
where
    Out: Send + 'static,
    Js: ToNapiValue + TypeName + 'static,
    F: FnOnce() -> std::result::Result<Out, LocusError> + Send + 'static,
{
    AsyncTask::new(CoreTask::new(compute_fn, resolve_fn))
}
