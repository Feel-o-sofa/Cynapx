(function_item 
    name: (identifier) @function.name
    parameters: (parameters) @function.params
    return_type: (_)? @function.return
) @function.def
(struct_item name: (type_identifier) @class.name) @class.def
(enum_item name: (type_identifier) @class.name) @class.def
(trait_item name: (type_identifier) @interface.name) @interface.def
(function_signature_item name: (identifier) @function.name parameters: (parameters) @function.params) @function.def
(impl_item trait: (_) @relation.implements)
(impl_item type: (_) @class.name) @class.def
(mod_item name: (identifier) @module.name) @module.def
(mod_item name: (identifier) @import.modname) @import.moddecl
(call_expression function: (_) @call.name) @call.expr
(use_declaration) @import.def
