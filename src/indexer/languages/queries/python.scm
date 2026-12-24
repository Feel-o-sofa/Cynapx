(function_definition 
    name: (identifier) @function.name 
    parameters: (parameters) @function.params
    return_type: (type)? @function.return) @function.def
(class_definition 
    name: (identifier) @class.name
    (argument_list [(identifier) (attribute) (subscript)] @relation.inherits)?) @class.def
(call function: (identifier) @call.name) @call.expr
(call function: (attribute attribute: (identifier) @call.name)) @call.expr
(decorator [(identifier) (attribute)] @call.name) @call.expr
(import_statement) @import.stmt
(import_from_statement) @import.from_stmt
; A function used as a value (`command=self.apply`, `{"run": run}`): whoever receives it runs it.
(argument_list (identifier) @ref.name @ref.expr)
(argument_list (attribute attribute: (identifier) @ref.name) @ref.expr)
(keyword_argument value: (identifier) @ref.name @ref.expr)
(keyword_argument value: (attribute attribute: (identifier) @ref.name) @ref.expr)
(list (identifier) @ref.name @ref.expr)
(list (attribute attribute: (identifier) @ref.name) @ref.expr)
(tuple (identifier) @ref.name @ref.expr)
(tuple (attribute attribute: (identifier) @ref.name) @ref.expr)
(set (identifier) @ref.name @ref.expr)
(set (attribute attribute: (identifier) @ref.name) @ref.expr)
(pair value: (identifier) @ref.name @ref.expr)
(pair value: (attribute attribute: (identifier) @ref.name) @ref.expr)
(assignment right: (identifier) @ref.name @ref.expr)
(assignment right: (attribute attribute: (identifier) @ref.name) @ref.expr)
(return_statement (identifier) @ref.name @ref.expr)
(return_statement (attribute attribute: (identifier) @ref.name) @ref.expr)
(expression_list (identifier) @ref.name @ref.expr)
(expression_list (attribute attribute: (identifier) @ref.name) @ref.expr)
(conditional_expression (identifier) @ref.name @ref.expr)
(conditional_expression (attribute attribute: (identifier) @ref.name) @ref.expr)
(boolean_operator (identifier) @ref.name @ref.expr)
(boolean_operator (attribute attribute: (identifier) @ref.name) @ref.expr)
(default_parameter value: (identifier) @ref.name @ref.expr)
(default_parameter value: (attribute attribute: (identifier) @ref.name) @ref.expr)
(typed_default_parameter value: (identifier) @ref.name @ref.expr)
(typed_default_parameter value: (attribute attribute: (identifier) @ref.name) @ref.expr)
(lambda body: (identifier) @ref.name @ref.expr)
(lambda body: (attribute attribute: (identifier) @ref.name) @ref.expr)
; Any other attribute: a call only if it is a property.
(attribute attribute: (identifier) @attr.name @attr.expr)
